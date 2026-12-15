// Client-side event category/type validation.
//
// Intervals rejects race and TARGET events without a sport `type`
// (422 "type is required for category RACE_C") — observed in prod
// Dec 15, 2026, when a caller created a triathlon RACE_C with no type
// and had to retry. Catch it here with a helpful error instead of
// passing the raw 422 through.
//
// Pure module: no imports, so node --test can load it directly.

export const TYPE_REQUIRED_CATEGORIES = new Set([
  "RACE_A",
  "RACE_B",
  "RACE_C",
  "TARGET",
]);

/**
 * Returns a helpful error message when `category` requires a sport
 * `type` and none will be supplied, else null.
 *
 * `typeWillDefault` covers paths that fill `type` themselves
 * (hevy_routine_id → WeightTraining, workout.sport) — though both are
 * rejected/meaningless on race events, TARGET + workout is possible.
 */
export function eventCategoryTypeError(
  category: string | undefined,
  type: string | undefined,
  typeWillDefault = false,
): string | null {
  if (!category || !TYPE_REQUIRED_CATEGORIES.has(category)) return null;
  if (type !== undefined || typeWillDefault) return null;
  const hint =
    category === "TARGET"
      ? "the sport the target applies to"
      : "the race sport, e.g. 'Run', 'Ride', or 'Swim'";
  return `category ${category} requires a \`type\` (${hint}) — Intervals rejects ${category} events without one. Pass type explicitly.`;
}
