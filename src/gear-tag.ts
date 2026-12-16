// Gear auto-tag decision (pure): a planned workout can carry
// meta.gear_id in its structured JSON; when the paired activity
// arrives, the plan's gear wins. No gear in plan → skip; activity
// already on that gear → skip (idempotency: the UPDATED event our own
// PUT fires re-checks and no-ops, no tag needed); otherwise set.

export type GearTagDecision =
  | { status: "set"; gearId: string; previousGearId: string | null }
  | {
      status: "skip";
      reason: "no_gear_in_plan" | "already_set";
      gearId: string | null;
    };

export function planGearId(workout: unknown): string | null {
  if (!workout || typeof workout !== "object") return null;
  const meta = (workout as Record<string, unknown>).meta;
  if (!meta || typeof meta !== "object") return null;
  const gearId = (meta as Record<string, unknown>).gear_id;
  return typeof gearId === "string" && /^\d+$/.test(gearId) ? gearId : null;
}

export function activityGearId(activity: unknown): string | null {
  if (!activity || typeof activity !== "object") return null;
  const gear = (activity as Record<string, unknown>).gear;
  if (!gear || typeof gear !== "object") return null;
  const id = (gear as Record<string, unknown>).id;
  return typeof id === "string" && id !== "" ? id : null;
}

export function decideGearTag(
  activity: unknown,
  workout: unknown,
): GearTagDecision {
  const gearId = planGearId(workout);
  if (!gearId) {
    return { status: "skip", reason: "no_gear_in_plan", gearId: null };
  }
  const previousGearId = activityGearId(activity);
  if (previousGearId === gearId) {
    return { status: "skip", reason: "already_set", gearId };
  }
  return { status: "set", gearId, previousGearId };
}

// Non-structured events (race events reject the workout JSON) carry
// the gear in a lightweight meta comment in the description instead:
//   <!-- workoutcontext-meta {"gear_id":"76171"} -->
// Verified on the staging dummy Dec 16, 2026: Intervals preserves
// HTML comments in race-event descriptions across create and update.
const GEAR_META_RE =
  /<!--\s*workoutcontext-meta\s+(\{[^}]*\})\s*-->/;

export function gearMetaComment(gearId: string): string {
  return `<!-- workoutcontext-meta ${JSON.stringify({ gear_id: gearId })} -->`;
}

export function parseGearMetaComment(description: unknown): string | null {
  if (typeof description !== "string") return null;
  const m = description.match(GEAR_META_RE);
  if (!m) return null;
  try {
    const parsed = JSON.parse(m[1]) as Record<string, unknown>;
    const gearId = parsed.gear_id;
    return typeof gearId === "string" && /^\d+$/.test(gearId) ? gearId : null;
  } catch {
    return null;
  }
}

// Set/replace the meta comment in a description, preserving the rest.
export function withGearMetaComment(
  description: string | undefined,
  gearId: string,
): string {
  const base = (description ?? "").replace(GEAR_META_RE, "").trimEnd();
  return base
    ? `${base}\n\n${gearMetaComment(gearId)}`
    : gearMetaComment(gearId);
}

// Merge a top-level gear_id param into a workout object as
// meta.gear_id. Returns null on conflict (workout already names a
// different gear) so the caller can reject with a clear error.
export function injectGearId(
  workout: unknown,
  gearId: string,
): Record<string, unknown> | null {
  if (!workout || typeof workout !== "object" || Array.isArray(workout)) {
    return null;
  }
  const w = workout as Record<string, unknown>;
  const meta =
    w.meta && typeof w.meta === "object" && !Array.isArray(w.meta)
      ? (w.meta as Record<string, unknown>)
      : {};
  if (meta.gear_id !== undefined && meta.gear_id !== gearId) return null;
  return { ...w, meta: { ...meta, gear_id: gearId } };
}
