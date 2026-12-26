// Pure validation for intervals_update_activity bodies — no imports, so
// it is unit-testable under node --test (see
// test/activity-update.test.ts).
//
// Guards fail fast with a message the calling assistant can act
// on instead of Intervals' terse 422:
// 1. a flat `gear_id` top-level field — not a real Intervals activity
//    field (Intervals rejects it as "Unknown custom field [gear_id]");
//    the gear goes in `gear: { id }`.
// 2. `icu_average_watts` — computed by Intervals from the power stream,
//    not writable (422 "Unknown custom field [icu_average_watts]").
//    Assistants keep guessing/round-tripping it when hand-logging
//    manual activities, and the atomic PUT rejection sinks legitimate
//    fields bundled with it (3 hits in 7 days, Dec 2026). Narrow on
//    purpose: `icu_training_load` is writable, so no blanket icu_*
//    block.
// 3. a `gear.id` that is not in the athlete's gear list — the handler
//    fetches the list once via GET /athlete/{id}/gear before the PUT and
//    passes it here, so this check stays pure. A missing/unreadable list
//    fails open (returns null) and the PUT goes ahead for Intervals to
//    decide. An empty-string id is clear-gear intent, but Intervals has
//    no clear shape: `gear: null` and `gear: {id: null}` are PUT-null
//    no-ops, `gear: {id: ""}` and `{id: "0"}` 422 "Gear not found"
//    (all verified on the staging dummy Dec 15, 2026) — so it is
//    rejected with that explanation. A `g<digits>` id is a Strava-style
//    gear id and gets a hint.

export function findActivityUpdateBodyError(
  body: Record<string, unknown>,
): string | null {
  if ("gear_id" in body) {
    return (
      'gear_id is not an Intervals activity field — set the shoe/gear with ' +
      'body {"gear": {"id": "<gear id>"}} using an id from intervals_list_gear.'
    );
  }
  if ("icu_average_watts" in body) {
    return (
      "icu_average_watts is computed by Intervals from the power stream " +
      "and cannot be set — drop it; for a manual activity, put the " +
      "average power in the name or description."
    );
  }
  return null;
}

export function findUnknownGearId(
  body: Record<string, unknown>,
  gearList: unknown,
): string | null {
  const gear = body.gear;
  if (gear === null || typeof gear !== "object" || Array.isArray(gear)) {
    return null;
  }
  const id = (gear as Record<string, unknown>).id;
  if (id === undefined || id === null) return null;
  if (id === "") {
    return (
      "empty gear id: Intervals' API cannot clear gear from an activity " +
      "(gear: null is a no-op upstream) — remove it on the Intervals.icu " +
      "website, or assign a different gear id from intervals_list_gear."
    );
  }
  // Fail open when the list is missing or malformed: the PUT goes ahead
  // and Intervals decides.
  if (!Array.isArray(gearList)) return null;
  const known = new Set(
    gearList.map((g) =>
      String((g as Record<string, unknown> | null)?.id ?? ""),
    ),
  );
  if (!known.has(String(id))) {
    const hint = /^g\d+$/.test(String(id))
      ? ` "${String(id)}" looks like a Strava gear id; Intervals gear ids are numeric.`
      : !/^\d+$/.test(String(id))
        ? " Intervals gear ids are numeric."
        : "";
    return (
      `gear id "${String(id)}" is not in the athlete's gear list — ` +
      `use an id from intervals_list_gear.${hint}`
    );
  }
  return null;
}
