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
