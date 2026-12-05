// Plain-text rendering of a Hevy workout into an Intervals activity
// description (the Notes section in Intervals' UI).
//
// Intervals notes are plain text EVERYWHERE — the web app does not render
// markdown in exercise notes either (Dec 5, 2026, Jae's correction) — so
// this emits no `###`, no `[text](url)`, no `*emphasis*`. The previous
// markdown form rendered literally on web and iOS alike.
//
// Weights render in the athlete's Intervals unit preference: imperial
// (`measurement_preference: "feet"` / `weight_pref_lb: true` on the
// athlete profile) shows lb, metric shows kg. Hevy stores kg internally,
// converted from the entered lb — rounding to 1 decimal recovers the
// entered value (70 lb -> 31.751504 kg -> 70 lb).
//
// This module is pure (no imports) so node --test can import it directly.
// The strength monitor (`check_new_strength_rides.py`,
// `parse_strength_description`) parses this exact format — keep the two in
// sync, and keep the monitor accepting the old markdown form too.

export interface HevySet {
  // Hevy's response uses `type` (e.g. "warmup", "normal"); not `set_type`
  // which was an earlier-API guess and reads as undefined → "normal" for
  // every set today. Confirmed via /v1/workouts/<id> inspection.
  type?: string;
  weight_kg?: number | null;
  reps?: number | null;
  duration_seconds?: number | null;
  distance_meters?: number | null;
  rpe?: number | null;
}

export interface HevyExercise {
  title?: string;
  // Hevy's exercise-template id (hex UUID). The raw API carries it; the
  // Cadence map is keyed by it, so the stamp path needs it. (The public
  // API also returns it — earlier versions of this interface omitted it
  // because the description renderer never used it.)
  exercise_template_id?: string | null;
  superset_id?: number | null;
  notes?: string | null;
  sets?: HevySet[];
}

export interface HevyWorkout {
  id: string;
  title?: string;
  description?: string;
  start_time: string; // ISO 8601, typically with Z suffix
  end_time: string;
  exercises?: HevyExercise[];
}

// Intervals.icu's event API round-trips non-ASCII characters as mojibake
// (latin-1-encoded UTF-8 bytes), which breaks idempotency comparisons on
// subsequent syncs. We strip workout titles + descriptions to ASCII before
// writing — same approach as `_ascii_clean` in fitness_mcp.py.
const PUNCT_FOLD: Record<string, string> = {
  "–": "-",
  "—": "-", // en/em dash
  "‘": "'",
  "’": "'", // smart single quotes
  "“": '"',
  "”": '"', // smart double quotes
  "×": "x",
  "•": "*",
  "·": "*",
};

export function asciiClean(s: string | null | undefined): string {
  if (!s) return "";
  let out = s;
  for (const [k, v] of Object.entries(PUNCT_FOLD)) out = out.split(k).join(v);
  out = out.normalize("NFKD").replace(/\p{M}/gu, "");
  return out.replace(/[^\x00-\x7F]/g, "-");
}

// Python's `:g` format: drop trailing zeros, no unnecessary decimals.
function formatNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : String(parseFloat(n.toFixed(6)));
}

// Hevy's own lb→kg factor (src/hevy.ts: "lb × 0.453592 = kg").
const KG_PER_LB = 0.453592;

// One weight in the athlete's preferred unit, rounded to 1 decimal
// (which recovers the entered value for lb-converted kg). Trailing zeros
// are dropped by formatNumber: 70 lb, 62.5 lb, 31.8 kg.
export function formatWeight(kg: number, imperial: boolean): string {
  if (imperial) {
    return `${formatNumber(Math.round((kg / KG_PER_LB) * 10) / 10)} lb`;
  }
  return `${formatNumber(Math.round(kg * 10) / 10)} kg`;
}

// Renders one set as a bullet line. Weight is rendered whenever present,
// even without reps — previously it was only rendered inside the reps
// branch, which dropped the weight for weighted distance sets (e.g. a
// 20m walking Lunge with dumbbells).
export function formatSet(s: HevySet, imperial: boolean): string {
  const parts: string[] = [];
  const setType = (s.type ?? "normal").toLowerCase();
  if (setType !== "normal") parts.push(setType.toUpperCase());
  if (s.reps != null) {
    if (s.weight_kg) parts.push(`${formatWeight(s.weight_kg, imperial)} x ${s.reps}`);
    else parts.push(`${s.reps} reps`);
  } else if (s.weight_kg) {
    parts.push(formatWeight(s.weight_kg, imperial));
  }
  if (s.duration_seconds) parts.push(`${s.duration_seconds}s`);
  if (s.distance_meters) parts.push(`${formatNumber(s.distance_meters)}m`);
  if (s.rpe) parts.push(`RPE ${formatNumber(s.rpe)}`);
  return parts.length ? "  - " + parts.join(", ") : "  - (empty set)";
}

export function renderDescription(workout: HevyWorkout, imperial: boolean): string {
  // Header: link back to the Hevy workout (UUID URLs resolve in Hevy's web
  // app). Bare URL — iOS auto-links it, and markdown link form renders
  // literally in Notes.
  const hevyUrl = `https://hevy.com/workout/${workout.id}`;
  const lines: string[] = [`Hevy source: ${hevyUrl}`, ""];

  for (const ex of workout.exercises ?? []) {
    const title = asciiClean(ex.title ?? "Exercise");
    // Trailing colon is the section marker: the strength monitor keys
    // sections on it, and it reads as a plain-text header. Notes are
    // indented so they can never be mistaken for a header.
    let header = `${title}:`;
    if (ex.superset_id != null) header = `${title} (superset ${ex.superset_id}):`;
    lines.push(header);
    if (ex.notes) lines.push(`  ${asciiClean(ex.notes)}`);
    // Set values are numeric — ASCII-safe by construction, no clean needed.
    for (const s of ex.sets ?? []) lines.push(formatSet(s, imperial));
    lines.push("");
  }
  if (workout.description) {
    lines.push(asciiClean(workout.description));
    lines.push("");
  }
  // Footer carries an intentional 💪 — the idempotency comparison applies
  // repairMojibake to the read-back description so a Latin-1 round-trip
  // by Intervals doesn't force a spurious re-PUT every sync.
  lines.push("Synced using WorkoutContext.fit 💪");
  return lines.join("\n").trim();
}
