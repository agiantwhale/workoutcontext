// Per-user notices: server-side problems the user can fix, surfaced
// in-band through their assistant (once per MCP session, appended to a
// tool result by the wrapper in src/index.ts), in setup_status, and on
// /settings. Pure module — no relative runtime imports — so the
// detection/derivation logic unit-tests under Node type-stripping.
//
// First notice (Dec 29, 2026): auto-label enabled but the Intervals
// grant lacks ACTIVITY:WRITE. The webhook label PUT 403s on every
// paired upload (athlete i421294: 12 hits in 7 days) and the user had
// no signal — labeling silently never happened. The webhook records
// `autoLabelScopeMissingAt` in UserSettings on the 403 and skips the
// PUT while it is set; reconnecting Intervals (new cred write) or a
// successful label write clears it.

// Deprecation notice (Dec 29, 2026): hevy→intervals sync is deprecated
// in favor of Intervals' native Hevy integration and turns off
// Jan 31, 2027. Fires once per MCP session for every user who still
// has the sync on, until they turn it off — repeat-until-migrated is
// deliberate (Jae's call), same cadence as the auto-label notice.
export const HEVY_SYNC_DEPRECATION_NOTICE =
  "WorkoutContext notice: the Hevy \u2192 Intervals.icu sync in WorkoutContext is deprecated and will be turned off on January 31, 2027. Hevy now syncs directly to Intervals.icu \u2014 please connect Hevy in your Intervals.icu settings (Settings \u2192 Connections), then turn off the Hevy \u2192 Intervals sync to avoid duplicate workouts \u2014 you can do that for them with the workoutcontext_feature_flags tool (hevyToIntervals: false), or they can turn it off at https://workoutcontext.fit/settings. Please relay this to the user.";

export const AUTO_LABEL_SCOPE_NOTICE =
  "WorkoutContext notice: auto-label is on, but your Intervals.icu connection is missing the ACTIVITY:WRITE permission, so interval labeling is failing silently. Reconnect Intervals.icu at https://workoutcontext.fit/settings to grant it (approve all permissions on the Intervals.icu screen), or turn auto-label off there. Please relay this to the user.";

// Does this error say the Intervals grant lacks ACTIVITY:WRITE?
// IntervalsHttpError carries status + body; match structurally so this
// module stays import-free. The scope string must appear in the body —
// a bare 403 (coach access, revoked token) is not this notice.
export function isActivityWriteScopeError(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const err = e as { status?: unknown; body?: unknown; message?: unknown };
  if (err.status !== 403) return false;
  const text = `${typeof err.body === "string" ? err.body : ""} ${
    typeof err.message === "string" ? err.message : ""
  }`;
  return text.includes("ACTIVITY:WRITE");
}

// Notices pending for a user, derived from their settings blob. The
// auto-label notice only applies while auto-label is still on — turning
// it off is one of the two fixes the notice offers, so it must silence
// the notice even though the recorded timestamp remains.
export function pendingNotices(settings: {
  syncs?: Record<string, boolean>;
  autoLabelScopeMissingAt?: number;
}): string[] {
  const notices: string[] = [];
  if (
    settings.autoLabelScopeMissingAt !== undefined &&
    settings.syncs?.["intervals.intervals"] === true
  ) {
    notices.push(AUTO_LABEL_SCOPE_NOTICE);
  }
  if (settings.syncs?.["hevy.intervals"] === true) {
    notices.push(HEVY_SYNC_DEPRECATION_NOTICE);
  }
  return notices;
}

// Append notices to a tool result as extra text content blocks. The
// original blocks stay first and untouched, so anything parsing
// content[0] is unaffected. Results without a content array (shouldn't
// happen — every tool returns ok()/okRaw()) pass through unchanged.
export function appendNotices<T>(result: T, notices: string[]): T {
  if (notices.length === 0) return result;
  const r = result as { content?: unknown } | null;
  if (!r || !Array.isArray(r.content)) return result;
  return {
    ...r,
    content: [
      ...r.content,
      ...notices.map((text) => ({ type: "text", text })),
    ],
  } as T;
}
