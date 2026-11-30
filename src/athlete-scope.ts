// Coach access (Option A): per-call athlete targeting. Pure helpers with
// no imports, so they are unit-testable under node --test (see
// test/athlete-scope.test.ts). The MCP handlers in src/intervals.ts call
// these; the Intervals 403 check itself stays in the handler, where
// IntervalsHttpError is available.
//
// The rule throughout: an explicit athlete id is never silently replaced
// by self. Omit the id and the call targets the authenticated athlete;
// pass an id and the call targets that athlete, or fails clearly.

/** Resolve the athlete a call targets: an explicit id wins, otherwise self. */
export function resolveAthleteId(
  requested: string | undefined,
  sessionAthleteId: string,
): string {
  const id = requested?.trim();
  return id ? id : sessionAthleteId;
}

/** True when the call targets someone other than the authenticated athlete. */
export function isCoachTarget(
  requested: string | undefined,
  sessionAthleteId: string,
): boolean {
  const id = requested?.trim();
  return !!id && id !== sessionAthleteId;
}

/**
 * Clear error when a coach tries to schedule a Hevy routine on someone
 * else's calendar: a Hevy routine belongs to the caller's Hevy account,
 * so it can only be scheduled on their own schedule.
 */
export function hevyRoutineNotForCoachMessage(): string {
  return (
    "hevy_routine_id is only supported for your own schedule — a Hevy routine " +
    "belongs to your Hevy account, so it cannot be scheduled on a coached " +
    "athlete's calendar. Pass a structured workout (workout) instead."
  );
}

/**
 * Clear error for an Intervals 403 on a coach target: names the athlete
 * and the exact setting that fixes it. Nothing was read or written.
 */
export function coachAccessDeniedMessage(athleteId: string): string {
  return (
    `Intervals refused access to athlete ${athleteId} (403). ` +
    `That athlete must have accepted you as their coach and enabled ` +
    `Settings → Apps → "Who can access your data using apps" → "Your coaches" ` +
    `(or "Your followers & coaches"). Nothing was read or written.`
  );
}
