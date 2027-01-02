import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { ok, okRaw } from "./util.js";
import { retryAfterMs } from "./retry-after.js";
import {
  addActivitiesFormatted,
  addAthleteFormatted,
  addWellnessFormatted,
  unitsFromAthleteProfile,
  type AthleteUnits,
} from "./formatted-fields.js";
import { createLogger, UNKNOWN_USER_ID, verifyRefetchNote, type Logger } from "./logging.js";
import {
  extractIntervalsList,
  findIntervalByPosition,
  intervalError,
  isNoOpFlip,
  planBulkWrite,
  planSingleWrite,
  resolveIntervalPosition,
  validateActivityIntervalWrites,
} from "./activity-intervals.js";
import {
  coachAccessDeniedMessage,
  hevyRoutineNotForCoachMessage,
  isCoachTarget,
  resolveAthleteId,
} from "./athlete-scope.js";
import {
  deriveLabelSpec,
  deriveLapLabelSpec,
  extractStreams,
  isAlreadyLabeled,
  specOverlaps,
  verifySpec,
} from "./activity-labeler.js";
import { decideStrengthLoad } from "./strength-load.js";
import {
  decideGearTag,
  injectGearId,
  parseGearMetaComment,
  planGearId,
  withGearMetaComment,
} from "./gear-tag.js";
import {
  bulkCreateLogEntries,
  classifyIntervalsCreateCall,
} from "./create-event-logging.js";
import {
  findActivityUpdateBodyError,
  findUnknownGearId,
} from "./activity-update.js";
import {
  activityBodyFields,
  activityFilterSchema,
  activityMessageFields,
  activityStreamFields,
  applyPlanFields,
  athleteIdField,
  athleteRouteFields,
  athleteUpdateFields,
  chatMessageFields,
  customItemFields,
  duplicateEventsFields,
  duplicateWorkoutsFields,
  eventCategoryValues,
  eventRangeUpdateFields,
  folderFields,
  gearBodyFields,
  gearReminderFields,
  gearReplaceFields,
  libraryWorkoutBodyFields,
  manualActivityCreateFields,
  planWorkoutRangeFields,
  sharedWithFields,
  sportSettingsFields,
  sportTypeValues,
  trainingPlanUpdateFields,
  weatherConfigFields,
  wellnessFields,
} from "./activity-body-schema.js";
import { eventCategoryTypeError } from "./event-validation.js";
import {
  applyWorkoutPatch,
  assertStructuredWorkoutAllowedForCategory,
  coerceWorkoutParam,
  expandSteps,
  extractWorkoutFromDescription,
  formatZodIssues,
  isWorkoutError,
  liftCaptionFromWorkout,
  normalizeWorkout,
  parseWorkoutJson,
  renderWorkoutDescription,
  stableExternalId,
  storedWorkoutJsonSchema,
  toIntervalsError,
  verifyWorkoutEventWithRetry,
  workoutError,
  workoutJsonSchemaDocument,
  type StoredWorkoutJson,
  type VerifiedSummary,
} from "./workout-render.js";
import {
  type HevyRoutinePrescription,
  type HevyRoutineVerification,
  extractHevyRoutineId,
  extractHevyRoutinePrescription,
  fetchHevyRoutinePrescription,
  renderHevyRoutineDescription,
  verifyHevyRoutineEvent,
} from "./hevy-routine-prescription.js";
import {
  CadencePlanInputSchema,
  cadencePlanComment,
  extractCadencePlan,
  renderCadencePlanFromRoutine,
  resolveCadencePlanInput,
  searchCadenceExercises,
  withCadencePlanComment,
  type CadenceMap,
  type CadencePlan,
  type CadenceRoutineInput,
} from "./cadence-strength.js";
import { CADENCE_MAP_SNAPSHOT } from "./cadence-map-snapshot.js";
import type {
  HevySyncOptions,
  HevySyncResult,
} from "./hevy-intervals-sync.js";
import { normalizeIntervalsDate, normalizeIntervalsDateTime } from "./intervals-datetime.js";
import {
  applyLibraryCap,
  pageLibraryWorkouts,
  slimFolders,
} from "./library-paging.js";
import { clampedEndIndexFromError } from "./interval-stats-clamp.js";
import {
  DEFAULT_STREAM_MAX_POINTS,
  MAX_STREAM_MAX_POINTS,
  downsampleStreams,
} from "./stream-downsample.js";
import {
  COACHING_FOLDER_NAME,
  COACHING_MAX_NOTE_CHARS,
  findCoachingFolder,
  findCoachingNote,
  shapeCoachingFile,
} from "./coaching-file.js";
import type { OAuthProviderConfig } from "./oauth.js";

const INTERVALS_BASE = "https://intervals.icu/api/v1";

// All scopes Intervals.icu exposes. Intervals' OAuth requires each category
// appear at most once (listing both ACTIVITY:READ and ACTIVITY:WRITE returns
// "Duplicate scope ACTIVITY"). WRITE implies READ on intervals.icu, so we
// just request WRITE for everything we need to mutate.
export const INTERVALS_DEFAULT_SCOPES =
  "ACTIVITY:WRITE,WELLNESS:WRITE,CALENDAR:WRITE,LIBRARY:WRITE,SETTINGS:WRITE,CHATS:WRITE";

// Intervals.icu's OAuth is unusually simple: tokens don't expire and there
// is no refresh_token grant. We set expiresAt arbitrarily far in the future
// so makeAccessTokenGetter's refresh-on-expiry path never fires.
const NEVER_EXPIRES = Number.MAX_SAFE_INTEGER;

export const INTERVALS_OAUTH: OAuthProviderConfig = {
  label: "Intervals.icu",
  authorizeUrl: "https://intervals.icu/oauth/authorize",
  tokenUrl: "https://intervals.icu/api/oauth/token",
  scopes: INTERVALS_DEFAULT_SCOPES,
  scopeSeparator: ",",
  parseTokenResponse: (raw) => {
    const j = raw as { access_token: string; scope?: string };
    return {
      accessToken: j.access_token,
      // Intervals tokens don't expire (replaced only when the user re-auths)
      // and there is no refresh_token. We never need to refresh, so an empty
      // refreshToken is fine — the never-fresh check on expiresAt guards it.
      refreshToken: "",
      expiresAt: NEVER_EXPIRES,
    };
  },
  identityFromTokenResponse: (raw) => {
    const j = raw as { athlete?: { id: string | number; name?: string } };
    if (!j.athlete?.id) return null;
    return {
      providerUserId: String(j.athlete.id),
      displayName: j.athlete.name ?? `athlete ${j.athlete.id}`,
    };
  },
  // Refresh / re-fetch identity should never be needed (token doesn't expire,
  // identity is in the initial token response). Defensive fallback hits
  // /athlete/0 which is the same identity endpoint we used in the API-key era.
  fetchIdentity: async (accessToken) => {
    const res = await fetch(`${INTERVALS_BASE}/athlete/0`, {
      headers: { Authorization: `Bearer ${accessToken}`, Accept: "application/json" },
    });
    if (!res.ok) throw new Error(`Intervals /athlete/0 fetch failed: ${res.status}`);
    const j = (await res.json()) as { id?: string | number; name?: string };
    if (j.id === undefined) throw new Error("Intervals /athlete/0 returned no id");
    return {
      providerUserId: String(j.id),
      displayName: j.name ?? `athlete ${j.id}`,
    };
  },
};

const DateRange = {
  oldest: z
    .string()
    .describe(
      "YYYY-MM-DD start date (inclusive), or a naive local datetime (YYYY-MM-DDTHH:MM:SS). An offset or Z suffix is stripped to local wall time — prefer the offset form over Z.",
    ),
  newest: z
    .string()
    .describe(
      "YYYY-MM-DD end date (inclusive), or a naive local datetime (YYYY-MM-DDTHH:MM:SS). An offset or Z suffix is stripped to local wall time — prefer the offset form over Z.",
    ),
};

// Activity-interval write bodies (issue #163): `type` is writable as
// WORK/RECOVERY only (the server rejects WARMUP/COOLDOWN with 400), `label`
// is the naming field, and the object is strict — unlisted keys are rejected
// by the SDK before the handler runs. A fresh z.object is built per tool
// from this shared field set so a per-tool .describe() cannot leak across.
const intervalBodyFields = {
  id: z.number().int().optional(),
  start_index: z.number().int().optional(),
  end_index: z.number().int().optional(),
  label: z.string().optional(),
  type: z.enum(["WORK", "RECOVERY"]).optional(),
};

// Fatigue-model variants for power-curve tools (spec: kj0/kj1; the
// plural curves endpoint also accepts "normal").
const fatigueModelValues = ["kj0", "kj1"] as const;
const fatigueVariantValues = ["normal", "kj0", "kj1"] as const;

// Query params carrying structured JSON (activity filters) must be
// JSON-encoded; everything else stringifies. The filter params accept
// an array of ActivityFilter objects or a JSON string of the same.
const FILTER_QUERY_KEYS = new Set(["f1", "f2", "f3", "filters"]);
function queryValue(key: string, value: unknown): string {
  if (FILTER_QUERY_KEYS.has(key) && typeof value !== "string")
    return JSON.stringify(value);
  return String(value);
}

function enc(x: string | number): string {
  return encodeURIComponent(String(x));
}

// Upstream HTTP failure, thrown by intervalsFetch. Message format is
// unchanged from the previous plain-Error throw
// (`Intervals <METHOD> <path> → <status>: <body>`) so existing callers
// that match on the message (e.g. the 404 probe in intervals_get_activity)
// keep working; the structured fields let the workout path (issue #164)
// report status/body/flow-step/retryability without parsing the message.
export class IntervalsHttpError extends Error {
  status: number;
  method: string;
  path: string;
  body: string;

  constructor(method: string, path: string, status: number, body: string) {
    super(`Intervals ${method} ${path} → ${status}: ${body}`);
    this.name = "IntervalsHttpError";
    this.status = status;
    this.method = method;
    this.path = path;
    this.body = body;
  }
}

// Coach access (Option A): map an Intervals 403 on a call that named a
// different athlete to a clear access error naming the athlete and the
// fix. Called from the tools/call wrapper in src/index.ts, which sees
// every tool call's args — one place covers every threaded tool, present
// and future. Any other error passes through unchanged; the wrapper logs
// the original error first, so the raw 403 stays in the logs.
export function mapCoachCallError(
  e: unknown,
  callArgs: unknown,
  sessionAthleteId: string | undefined,
): unknown {
  const target = (callArgs as Record<string, unknown> | null)?.athlete_id;
  if (
    typeof target === "string" &&
    target.trim() !== "" &&
    sessionAthleteId !== undefined &&
    target.trim() !== sessionAthleteId &&
    e instanceof IntervalsHttpError &&
    e.status === 403
  ) {
    return new Error(coachAccessDeniedMessage(target.trim()));
  }
  return e;
}

// Delete idempotency (Dec 29, 2026): deleting an already-gone event or
// activity 404s upstream, which callers read as failure and retry.
// Treat 404 as success with already_deleted so deletes are safely
// retryable; every other error passes through.
export async function deleteIdempotent(
  run: () => Promise<unknown>,
): Promise<boolean> {
  try {
    await run();
    return false;
  } catch (e) {
    if (e instanceof IntervalsHttpError && e.status === 404) return true;
    throw e;
  }
}

// === Shared Intervals client + labeler flow (webhook fan-out + MCP tool) ===
//
// The webhook fan-out (src/auth-handler.ts) runs the labeler for a user
// outside any MCP session, so the labeler flow and the interval-write
// machinery it uses live here at module level, parameterized by an
// Intervals fetch bound to a token getter. The MCP tool is a thin wrapper
// around runLabelActivityFromPlan with the session's fetch.

export type IntervalsFetchOptions = {
  rawOnParseError?: boolean;
  // Return the response body as raw text without JSON.parse. For huge
  // payloads the caller forwards verbatim (see okRaw) — parsing is the
  // memory multiplier. Error/429 handling is identical either way.
  rawText?: boolean;
};

export type IntervalsFetch = (
  path: string,
  init?: RequestInit,
  options?: IntervalsFetchOptions,
) => Promise<unknown>;

export function createIntervalsFetch(
  getAccessToken: () => Promise<string>,
): IntervalsFetch {
  return async (path: string, init: RequestInit = {}, options: IntervalsFetchOptions = {}) => {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await getAccessToken()}`);
    headers.set("Accept", "application/json");
    if (init.body) headers.set("Content-Type", "application/json");

    let res = await fetch(`${INTERVALS_BASE}${path}`, { ...init, headers });
    if (res.status === 429) {
      // Intervals API Terms 9.2 (effective Dec 31, 2026): back off
      // once, honoring Retry-After, before surfacing the rate limit.
      // Bodies are JSON strings at every call site, so resending the
      // same init is safe.
      const waitMs = retryAfterMs(res.headers.get("retry-after"));
      await res.text().catch(() => undefined);
      if (waitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, waitMs));
      }
      res = await fetch(`${INTERVALS_BASE}${path}`, { ...init, headers });
    }
    const text = await res.text();
    if (!res.ok) {
      throw new IntervalsHttpError(init.method ?? "GET", path, res.status, text);
    }
    if (options.rawText) return text;
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (e) {
      // Some endpoints return non-JSON on success (e.g. a .zwo workout
      // download is XML). Callers that opt in get the raw text instead
      // of a parse failure; everyone else keeps the loud error.
      if (options.rawOnParseError) return text;
      throw e;
    }
  };
}

// Re-fetch an activity's intervals (GET). Used between sequenced writes:
// every write reassigns ids, so the current list is the only source of
// the id to write next.
export async function fetchActivityIntervalsWith(
  intervalsFetch: IntervalsFetch,
  activityId: string,
): Promise<Array<Record<string, unknown>>> {
  const data = await intervalsFetch(`/activity/${enc(activityId)}/intervals`);
  return extractIntervalsList(data);
}

export function attachWorkout(event: unknown): unknown {
  if (event === null || typeof event !== "object") return event;
  const e = event as Record<string, unknown>;
  if (typeof e.description !== "string") return event;
  const workout = extractWorkoutFromDescription(e.description);
  const hevyRoutine = extractHevyRoutinePrescription(e.description);
  const cadencePlan = extractCadencePlan(e.description);
  // Gear auto-tag target: workout meta.gear_id, or the lightweight
  // meta comment on non-structured (e.g. race) events.
  const gearId = planGearId(workout) ?? parseGearMetaComment(e.description);
  if (!workout && !hevyRoutine && !cadencePlan && !gearId) return event;
  const out: Record<string, unknown> = { ...e };
  if (workout) out.workout = workout;
  if (hevyRoutine) out.hevy_routine = hevyRoutine;
  if (cadencePlan) out.cadence_strength = cadencePlan;
  if (gearId) out.gear_id = gearId;
  return out;
}

export function assertWrittenIntervalsPresent(
  after: Array<Record<string, unknown>>,
  body: Array<Record<string, unknown>>,
  activityId: string,
  phase: string,
): void {
  for (const item of body) {
    const start = item.start_index;
    const end = item.end_index;
    if (typeof start !== "number" || typeof end !== "number") continue;
    if (!findIntervalByPosition(after, start, end)) {
      throw intervalError(
        "INTERVAL_SET_COLLAPSED",
        `A written interval is missing after a ${phase} write (server re-analysis removed it).`,
        { activityId, start_index: start, end_index: end, phase, after_count: after.length },
        "Re-fetch the activity intervals and retry the write against the current set.",
      );
    }
  }
}

export async function applyBulkIntervalWritesWith(
  intervalsFetch: IntervalsFetch,
  activityId: string,
  all: boolean | undefined,
  body: Array<Record<string, unknown>>,
): Promise<unknown> {
  const plan = planBulkWrite(body);
  const qs = new URLSearchParams();
  if (all !== undefined) qs.set("all", String(all));
  const suffix = qs.toString() ? `?${qs}` : "";
  if (!plan.hasType) {
    return await intervalsFetch(`/activity/${enc(activityId)}/intervals${suffix}`,
      { method: "PUT", body: JSON.stringify(body) },
    );
  }
  // Phase A: the other fields in one bulk call (no type, no label).
  await intervalsFetch(`/activity/${enc(activityId)}/intervals${suffix}`,
    { method: "PUT", body: JSON.stringify(plan.structure) },
  );
  let current = await fetchActivityIntervalsWith(intervalsFetch, activityId);
  // Phase B: each type flip one at a time — a type write reassigns ids,
  // so batching flips against one fetched list scrambles the set.
  // No-op flips are skipped: a PUT that changes nothing can still
  // trigger a full server re-analysis that collapses the set.
  for (const flip of plan.flips) {
    const target = findIntervalByPosition(current, flip.start_index, flip.end_index);
    if (!target || typeof target.id !== "number") {
      throw intervalError(
        "INTERVAL_NOT_FOUND_AFTER_WRITE",
        "Could not find the interval to flip by position after the bulk write.",
        { activityId, start_index: flip.start_index, end_index: flip.end_index },
        "Re-fetch the activity intervals and retry the type flip against the current id.",
      );
    }
    if (isNoOpFlip(target, flip.type)) {
      continue;
    }
    await intervalsFetch(`/activity/${enc(activityId)}/intervals/${enc(target.id)}`,
      { method: "PUT", body: JSON.stringify({ type: flip.type }) },
    );
    const after = await fetchActivityIntervalsWith(intervalsFetch, activityId);
    assertWrittenIntervalsPresent(after, body, activityId, "type");
    current = after;
  }
  // Phase C: labels last, one single-interval PUT each. A bulk label
  // PUT resets types to WORK (bulk writes store WORK), undoing Phase
  // B's flips — so each label goes to its interval's id with a bare
  // {label} body, which preserves the type. Label PUTs do not
  // reassign ids.
  for (const label of plan.labels) {
    const target = findIntervalByPosition(current, label.start_index, label.end_index);
    if (!target || typeof target.id !== "number") {
      throw intervalError(
        "INTERVAL_NOT_FOUND_AFTER_WRITE",
        "Could not find the interval to label by position after the type flips.",
        { activityId, start_index: label.start_index, end_index: label.end_index },
        "Re-fetch the activity intervals and retry the label write against the current id.",
      );
    }
    await intervalsFetch(`/activity/${enc(activityId)}/intervals/${enc(target.id)}`,
      { method: "PUT", body: JSON.stringify({ label: label.label }) },
    );
    const after = await fetchActivityIntervalsWith(intervalsFetch, activityId);
    assertWrittenIntervalsPresent(after, body, activityId, "label");
    current = after;
  }
  return current;
}

export type LabelActivityResult = {
  activityId: string;
  eventId: string | number | null;
  status: "labeled" | "skipped" | "aborted";
  reason: string | null;
  detail?: Record<string, unknown>;
  spec: unknown[];
  verification: unknown;
  warnings?: string[];
};

// The labeler flow (issue #163): activity -> paired event -> stored
// structured workout JSON -> derive -> idempotency -> one bulk write ->
// verify. Returns the plain result object (the MCP tool wraps it with
// ok(); the webhook fan-out logs it). Never throws for domain outcomes;
// aborts write nothing.
export async function runLabelActivityFromPlan(
  intervalsFetch: IntervalsFetch,
  athleteId: string,
  activityId: string,
  // Optimization (#2, Nov 21, 2026): the webhook fan-out already fetched
  // the activity for the tag check — pass it in instead of fetching the
  // same activity a second time. The manual label tool omits it and the
  // fetch happens as before.
  preFetchedActivity?: Record<string, unknown>,
): Promise<LabelActivityResult> {
  const base = { activityId, eventId: null as string | number | null };
  // 1. Activity -> paired event.
  const activity =
    preFetchedActivity ??
    ((await intervalsFetch(
      `/activity/${enc(activityId)}`,
    )) as Record<string, unknown>);
  const eventId = activity.paired_event_id;
  if (typeof eventId !== "number" && typeof eventId !== "string") {
    return {
      ...base,
      status: "skipped",
      reason: "no_linked_plan",
      spec: [],
      verification: null,
    };
  }
  // 2. Event -> stored structured workout JSON (validated on read).
  const event = attachWorkout(
    await intervalsFetch(`/athlete/${enc(athleteId)}/events/${enc(eventId)}`),
  ) as Record<string, unknown>;
  const workout = event.workout as StoredWorkoutJson | undefined;
  if (!workout) {
    return {
      ...base,
      eventId,
      status: "aborted",
      reason: "plan_not_structured",
      spec: [],
      verification: null,
    };
  }
  // 3. Current intervals (idempotency + verification) + streams.
  const current = await fetchActivityIntervalsWith(intervalsFetch, activityId);
  const streams = extractStreams(
    await intervalsFetch(`/activity/${enc(activityId)}/streams`),
  );
  const movingTime =
    typeof activity.moving_time === "number" ? activity.moving_time : null;
  // 4. Derive the spec. When the activity has detected intervals
  // (the watch's laps), they are the structure — each lap gets the
  // (type, label) of the plan step in the same position (the Nth lap
  // is the Nth plan step), so a lap press that ends a step early is
  // honored. With no detected intervals, fall back to building the
  // spec from the plan windows.
  const deriveInput = {
    steps: expandSteps(workout),
    streams,
    movingTime,
  };
  const derivation =
    current.length > 0
      ? deriveLapLabelSpec({ ...deriveInput, detected: current })
      : deriveLabelSpec(deriveInput);
  if (derivation.status === "aborted") {
    return {
      ...base,
      eventId,
      status: "aborted",
      reason: derivation.reason,
      detail: derivation.detail,
      spec: [],
      verification: null,
    };
  }
  // 4b. Pre-write guard: Intervals 422s overlapping intervals. The lap
  // derivation sanitizes overlaps away, so this should never fire — if
  // it does, abort cleanly (the fan-out logs the result at info level)
  // instead of sending a doomed write that pages as a fan-out failure
  // and retries on every ACTIVITY_UPDATED.
  if (specOverlaps(derivation.spec)) {
    return {
      ...base,
      eventId,
      status: "aborted",
      reason: "overlapping_spec",
      detail: {
        message:
          "Derived label spec contains overlapping intervals; not written.",
        spec: derivation.spec,
      },
      spec: [],
      verification: null,
      warnings: derivation.warnings,
    };
  }
  // 5. Idempotency: skip when the spec already holds.
  if (isAlreadyLabeled(current, derivation.spec)) {
    return {
      ...base,
      eventId,
      status: "skipped",
      reason: "already_labeled",
      spec: derivation.spec,
      verification: { matched: true, mismatches: [] },
      warnings: derivation.warnings,
    };
  }
  // 6. One bulk write through the shared three-phase sequence, then
  // verify by re-fetch. all=true: the spec replaces the detected
  // intervals outright — a merge leaves stray blocks behind, and a
  // later type flip can collapse them (Nov 9 As Is run: 3 -> 1).
  const written = await applyBulkIntervalWritesWith(
    intervalsFetch,
    activityId,
    true,
    derivation.spec as unknown as Array<Record<string, unknown>>,
  );
  const after = extractIntervalsList(written);
  const verification = verifySpec(after, derivation.spec);
  if (!verification.matched) {
    return {
      ...base,
      eventId,
      status: "aborted",
      reason: "verification_failed",
      spec: derivation.spec,
      verification,
    };
  }
  return {
    ...base,
    eventId,
    status: "labeled",
    reason: null,
    spec: derivation.spec,
    verification,
    warnings: derivation.warnings,
  };
}

export type SetStrengthLoadResult = {
  activityId: string;
  status: "set" | "skipped";
  reason: string | null;
  session_rpe?: number;
  training_load?: number;
  previous_load?: number | null;
  inputs?: {
    duration_sec: number;
    mean_rpe: number;
    sets_counted: number;
    sets_excluded: number;
  };
};

// Manual strength-load fill (intervals_set_strength_load): fetch the
// activity, run the shared decideStrengthLoad guards/math
// (src/strength-load.ts — same core as the webhook automation and the
// Hevy sync), write icu_training_load + icu_rpe. Domain outcomes never
// throw; skips write nothing. Default fills only a null load; force
// overwrites an existing one (explicit caller intent — the webhook
// path never forces).
export async function runSetStrengthLoad(
  intervalsFetch: IntervalsFetch,
  activityId: string,
  opts?: { force?: boolean },
): Promise<SetStrengthLoadResult> {
  const activity = (await intervalsFetch(
    `/activity/${enc(activityId)}`,
  )) as Record<string, unknown>;
  const decision = decideStrengthLoad(activity, opts);
  if (decision.status === "skip") {
    return { activityId, status: "skipped", reason: decision.reason };
  }
  await intervalsFetch(`/activity/${enc(activityId)}`, {
    method: "PUT",
    body: JSON.stringify({
      icu_training_load: decision.trainingLoad,
      icu_rpe: decision.sessionRpe,
    }),
  });
  return {
    activityId,
    status: "set",
    reason: null,
    session_rpe: decision.sessionRpe,
    training_load: decision.trainingLoad,
    previous_load: decision.previousLoad,
    inputs: {
      duration_sec: decision.inputs.durationSec,
      mean_rpe: decision.inputs.meanRpe,
      sets_counted: decision.inputs.setsCounted,
      sets_excluded: decision.inputs.setsExcluded,
    },
  };
}


// Gear-existence validation on event write: a planned gear_id that
// doesn't exist would only fail weeks later at tag time, silently.
// Check it against the target athlete's gear list (coach targets
// check the coached athlete). Fail open on a flaky list fetch, same
// as the activity-update gear guard.
async function assertGearIdExists(
  intervalsFetch: IntervalsFetch,
  athleteId: string,
  gearId: string,
): Promise<void> {
  let gearList: unknown;
  try {
    gearList = await intervalsFetch(`/athlete/${enc(athleteId)}/gear`);
  } catch {
    return;
  }
  if (!Array.isArray(gearList)) return;
  const known = gearList.map((g) => {
    const rec = g as Record<string, unknown> | null;
    return { id: String(rec?.id ?? ""), name: rec?.name };
  });
  if (!known.some((g) => g.id === gearId)) {
    throw workoutError(
      "WORKOUT_VALIDATION",
      `gear_id "${gearId}" is not in the athlete's gear list.`,
      {
        gear_id: gearId,
        known_gear: known.map((g) => `${g.id} ${g.name ?? ""}`.trim()),
      },
      "Use an id from intervals_list_gear.",
    );
  }
}

export type TagActivityGearResult = {
  activityId: string;
  eventId: string | number | null;
  status: "set" | "skipped" | "error";
  reason: string | null;
  gear_id: string | null;
  previous_gear_id?: string | null;
};

// Gear auto-tag flow: activity -> paired event -> stored structured
// workout JSON -> meta.gear_id -> PUT {gear:{id}} when it differs.
// Shared by the webhook automation (own toggle, independent of
// auto-label) and the manual tool. Domain outcomes never throw; a
// rejected gear write (e.g. gear deleted since planning) returns
// status "error" with the upstream message instead of failing the
// fan-out.
export async function runTagActivityGearFromPlan(
  intervalsFetch: IntervalsFetch,
  athleteId: string,
  activityId: string,
  preFetchedActivity?: Record<string, unknown>,
): Promise<TagActivityGearResult> {
  const activity =
    preFetchedActivity ??
    ((await intervalsFetch(
      `/activity/${enc(activityId)}`,
    )) as Record<string, unknown>);
  const eventId = activity.paired_event_id;
  if (typeof eventId !== "number" && typeof eventId !== "string") {
    return {
      activityId,
      eventId: null,
      status: "skipped",
      reason: "no_linked_plan",
      gear_id: null,
    };
  }
  const event = attachWorkout(
    await intervalsFetch(`/athlete/${enc(athleteId)}/events/${enc(eventId)}`),
  ) as Record<string, unknown>;
  const workout = event.workout as StoredWorkoutJson | undefined;
  // Race/non-structured events carry gear in the meta comment
  // (attachWorkout surfaces it as gear_id); structured plans carry
  // meta.gear_id in the workout JSON. Either is the plan's gear.
  const decision = workout
    ? decideGearTag(activity, workout)
    : decideGearTag(activity, {
        meta: { gear_id: event.gear_id },
      });
  if (decision.status === "skip") {
    return {
      activityId,
      eventId,
      status: "skipped",
      reason: decision.reason,
      gear_id: decision.gearId,
    };
  }
  try {
    await intervalsFetch(`/activity/${enc(activityId)}`, {
      method: "PUT",
      body: JSON.stringify({ gear: { id: decision.gearId } }),
    });
  } catch (e) {
    return {
      activityId,
      eventId,
      status: "error",
      reason: e instanceof Error ? e.message : String(e),
      gear_id: decision.gearId,
      previous_gear_id: decision.previousGearId,
    };
  }
  return {
    activityId,
    eventId,
    status: "set",
    reason: null,
    gear_id: decision.gearId,
    previous_gear_id: decision.previousGearId,
  };
}

// Run-once marker for the webhook auto-label (issue #163 Phase 2): after a
// successful label the webhook tags the activity `intervals-labeled`, and
// later deliveries skip tagged activities — so a user edit or a re-link
// never re-runs the labeler. The tag lives on the activity (PUT {tags});
// the current tags are fetched first so other tags are never overwritten.
export const LABELED_TAG = "intervals-labeled";

export function hasActivityTag(
  activity: Record<string, unknown>,
  tag: string,
): boolean {
  const tags = activity.tags;
  return Array.isArray(tags) && tags.some((t) => t === tag);
}

export async function appendActivityTag(
  intervalsFetch: IntervalsFetch,
  activityId: string,
  tag: string,
): Promise<{ tagged: boolean; tags: unknown[] }> {
  const activity = (await intervalsFetch(
    `/activity/${enc(activityId)}`,
  )) as Record<string, unknown>;
  const tags = Array.isArray(activity.tags) ? [...activity.tags] : [];
  if (tags.includes(tag)) return { tagged: false, tags };
  tags.push(tag);
  await intervalsFetch(`/activity/${enc(activityId)}`, {
    method: "PUT",
    body: JSON.stringify({ tags }),
  });
  return { tagged: true, tags };
}

// Static, no provider needed: the workout JSON schema is the same for every
// athlete. Registered unconditionally (like check_server_version) so agents
// can discover the full schema before connecting Intervals or constructing
// their first workout. See issue #176.
export function registerWorkoutJsonSchemaTool(server: McpServer): void {
  server.tool(
    "intervals_get_workout_json_schema",
    "Return the full JSON Schema for the structured workout JSON (v1) accepted by the `workout` param on intervals_create_event / intervals_update_event. Use it to discover the exact shape (sections, steps, targets, ranges) before constructing a workout — the `workout` param description is only a summary. Cross-field rules (exactly one of distance/duration, one target key, metric/target consistency, label rules) are annotated as `description` text on the relevant nodes; the server still enforces them and surfaces violations as WORKOUT_VALIDATION errors.",
    {},
    async () => ok(workoutJsonSchemaDocument()),
  );
}

export function registerIntervalsTools(
  server: McpServer,
  getAccessToken: () => Promise<string>,
  athleteId?: string,
  // Optional Hevy API key getter (issue #169): needed only for the
  // `hevy_routine_id` path in intervals_create_event. When omitted or
  // when Hevy is not connected, that path throws a clear error.
  getHevyApiKey?: () => Promise<string>,
  // Bound structured logger (see src/logging.ts), built in init() from
  // the session user id. Handler-internal log lines go through it so
  // they carry the WorkoutContext user id; when absent the line is
  // still emitted with the unmapped placeholder rather than dropped.
  // syncHevyWorkout — the shared Hevy → Intervals sync (same function
  // the Hevy webhook calls). Built in index.ts where env + userId live;
  // when present, the manual sync tool below is registered.
  // getCadenceEnabled — reads the caller's Cadence sync setting
  // (UserSettings.cadenceStrengthSync) in index.ts, where env + userId
  // live. intervals_create_event uses it to decide whether a Hevy
  // routine create also carries the Cadence plan comment; an explicit
  // `cadence_strength` is written regardless of the setting.
  // loadCadenceMap — the canonical Hevy → Cadence map, loaded in
  // index.ts (runtime fetch + KV cache + snapshot fallback,
  // src/cadence-map.ts). When absent, the bundled snapshot is used.
  opts?: {
    log?: Logger;
    getCadenceEnabled?: () => Promise<boolean>;
    loadCadenceMap?: () => Promise<CadenceMap>;
    syncHevyWorkout?: (
      workoutId: string,
      opts?: HevySyncOptions,
    ) => Promise<HevySyncResult>;
  },
) {
  // "0" is the current-athlete placeholder ("the athlete the token belongs to").
  // server-side resolution handles per-user routing. Prefer the real id:
  // "0" is accepted as the current-athlete placeholder on most endpoints,
  // but the aggregate curve family (/athlete/0/activity-{power,hr,pace}-curves)
  // 403s with "Bearer is for a different athlete" and needs the literal id.
  const resolvedAthleteId = athleteId && athleteId !== "" ? athleteId : "0";
  const athlete = () => resolvedAthleteId;
  const log = opts?.log ?? createLogger(UNKNOWN_USER_ID);

  // Coach access (Option A): resolve a call's target athlete and log the
  // targeting on entry, so a coach action is distinguishable from a
  // self action in the logs. Returns the target id for the handler's
  // paths. A 403 on the target is mapped centrally — see
  // mapCoachCallError, applied by the tools/call wrapper in src/index.ts.
  function coachTarget(athleteId: string | undefined, tool: string): string {
    const target = resolveAthleteId(athleteId, athlete());
    if (isCoachTarget(athleteId, athlete())) {
      log.info("coach/target", { targetAthleteId: target, tool });
    }
    return target;
  }

  const intervalsFetch = createIntervalsFetch(getAccessToken);

  // Athlete display units for *_text companions, cached per target
  // athlete in this session registration. Refresh policy: an entry
  // is reused for at most 10 minutes, then the next read that needs
  // companions re-fetches the profile (units change rarely, but
  // staleness is user-visible; 10 minutes matches the official
  // connector's library cache). A failed fetch caches the dual-unit
  // fallback for 60 seconds so a profile outage doesn't add a
  // failing upstream call to every read. Coach targets cache under
  // their own id, so their units never mix with the caller's.
  const UNITS_TTL_MS = 10 * 60 * 1000;
  const UNITS_FAILURE_TTL_MS = 60 * 1000;
  const unitsCache = new Map<
    string,
    { units: AthleteUnits | null; fetchedAt: number; ttlMs: number }
  >();

  async function athleteUnits(target: string): Promise<AthleteUnits | null> {
    const cached = unitsCache.get(target);
    if (cached && Date.now() - cached.fetchedAt < cached.ttlMs) {
      return cached.units;
    }
    try {
      const profile = await intervalsFetch(`/athlete/${enc(target)}`);
      const units = unitsFromAthleteProfile(profile);
      unitsCache.set(target, {
        units,
        fetchedAt: Date.now(),
        ttlMs: UNITS_TTL_MS,
      });
      return units;
    } catch (e) {
      // Companions are decoration: never fail a read over units.
      log.info(
        "units/fetch",
        { targetAthleteId: target },
        `could not fetch athlete units, using dual-unit companions: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      unitsCache.set(target, {
        units: null,
        fetchedAt: Date.now(),
        ttlMs: UNITS_FAILURE_TTL_MS,
      });
      return null;
    }
  }

  // Seed the cache from a profile a tool already fetched
  // (intervals_get_athlete), so later reads skip the extra call.
  function seedAthleteUnits(target: string, profile: unknown): void {
    unitsCache.set(target, {
      units: unitsFromAthleteProfile(profile),
      fetchedAt: Date.now(),
      ttlMs: UNITS_TTL_MS,
    });
  }

  // Workout-JSON path (issue #164): wrap intervalsFetch so upstream
  // failures surface as INTERVALS_HTTP_ERROR with the flow step, event id,
  // and retryability (see toIntervalsError in workout-render.ts).
  async function intervalsFetchWorkout(
    path: string,
    init: RequestInit,
    flowStep: string,
    eventId?: string | number,
  ): Promise<unknown> {
    try {
      return await intervalsFetch(path, init);
    } catch (e) {
      throw toIntervalsError(e, flowStep, eventId);
    }
  }

  // Full PUT bundle from a fetched event (whitelist — never send
  // workout_doc back: sending workout_doc.steps on UPDATE silently drops
  // the steps). Nulls are omitted too: a fetched null means "not set",
  // and omitting a key leaves it unchanged.
  function eventPutBundle(event: Record<string, unknown>): Record<string, unknown> {
    const bundle: Record<string, unknown> = {};
    for (const k of [
      "start_date_local",
      "end_date_local",
      "name",
      "type",
      "category",
      "moving_time",
      "icu_training_load",
      "description",
      "external_id",
      "color",
      "indoor",
      "not_on_fitness_chart",
      "hide_from_athlete",
      "tags",
      "paired_activity_id",
    ]) {
      if (event[k] !== undefined && event[k] !== null) bundle[k] = event[k];
    }
    return bundle;
  }

  // Follow-up load override (create-then-update pattern): PUT the full
  // bundle with the planned load, re-fetch, and confirm it stuck.
  // `target` is the athlete the load applies to — defaults to self; the
  // coach paths (create/update event, bulk) pass their resolved target.
  async function applyPlannedLoad(
    event: Record<string, unknown>,
    plannedLoad: number,
    target: string = athlete(),
  ): Promise<Record<string, unknown>> {
    const eventId = event.id as string | number;
    const bundle = eventPutBundle(event);
    bundle.icu_training_load = plannedLoad;
    try {
      await intervalsFetch(`/athlete/${target}/events/${enc(eventId)}`, {
        method: "PUT",
        body: JSON.stringify(bundle),
      });
    } catch (e) {
      throw workoutError(
        "WORKOUT_LOAD_OVERRIDE_FAILED",
        `Load override failed for event ${eventId}.`,
        {
          event_id: eventId,
          planned_load: plannedLoad,
          upstream: e instanceof Error ? e.message : String(e),
        },
        "The event exists with the server-computed load — retry the override via intervals_update_event with icu_training_load.",
      );
    }
    const refetched = (await intervalsFetchWorkout(
      `/athlete/${target}/events/${enc(eventId)}`,
      {},
      "load override re-fetch",
      eventId,
    )) as Record<string, unknown>;
    if (refetched.icu_training_load !== plannedLoad) {
      throw workoutError(
        "WORKOUT_LOAD_OVERRIDE_FAILED",
        `Load override did not stick for event ${eventId} (expected load ${plannedLoad}, got ${refetched.icu_training_load ?? "none"}).`,
        {
          event_id: eventId,
          planned_load: plannedLoad,
          actual_load: refetched.icu_training_load ?? null,
        },
        "Retry the override via intervals_update_event with icu_training_load.",
      );
    }
    return refetched;
  }

  // Attach the stored workout JSON (from the HTML comment) to an event for
  // reads. Never throws — an unparseable comment just means no `workout`.
  // Also attaches the stored Hevy routine prescription as `hevy_routine`
  // (issue #169) when the comment carries one.
  // === Activities (existing) ===

  server.tool(
    "intervals_list_activities",
    "List the athlete's completed activities in a date range (oldest..newest, YYYY-MM-DD); this is the main read for recent training. Raw fields are metric (distance in metres, moving_time/elapsed_time in seconds, average_speed in m/s), with *_text companions (distance_text, moving_time_text, average_pace_text on runs) in the athlete's chosen units to quote directly. For planned workouts use intervals_list_events; for one activity in full, intervals_get_activity.",
    { ...DateRange, athlete_id: athleteIdField },
    async ({ oldest, newest, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_list_activities");
      const qs = new URLSearchParams({
        oldest: normalizeIntervalsDateTime(oldest),
        newest: normalizeIntervalsDateTime(newest),
      });
      const [data, units] = await Promise.all([
        intervalsFetch(`/athlete/${target}/activities?${qs}`),
        athleteUnits(target),
      ]);
      return ok(addActivitiesFormatted(data, units));
    },
  );

  server.tool(
    "intervals_get_activity",
    "Fetch a single Intervals.ICU activity by activity id (e.g. 'i123456789'). This is NOT a calendar event id — numeric calendar event ids live under intervals_get_event and link to activities via paired_event_id." +
      " TIP: for interval data (icu_intervals, icu_groups) without a second round-trip, call intervals_get_activities with ids set to this id and intervals:true.",
    { activityId: z.string().min(1) , athlete_id: athleteIdField},
    async ({ activityId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_activity");
      try {
        const [data, units] = await Promise.all([
          intervalsFetch(`/activity/${enc(activityId)}`),
          athleteUnits(target),
        ]);
        return ok(addActivitiesFormatted(data, units));
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!msg.includes("404")) throw e;
        // A calendar event id passed here 404s. Probe the events endpoint so
        // the error can name the id space instead of a bare "not found".
        try {
          await intervalsFetch(`/athlete/${target}/events/${enc(activityId)}`);
          throw new Error(
            `No activity with id '${activityId}' — but a calendar event with that id exists. ` +
              `Calendar event ids are not activity ids: fetch the event via intervals_get_event and follow its paired_activity_id, ` +
              `or pass the activity id (e.g. 'i123456789'). (Upstream: ${msg})`,
          );
        } catch (probe) {
          if (probe instanceof Error && probe.message.startsWith("No activity with id")) throw probe;
          throw new Error(
            `No activity with id '${activityId}'. Activity ids look like 'i123456789'; ` +
              `numeric calendar event ids are a different id space (see intervals_get_event and paired_event_id). (Upstream: ${msg})`,
          );
        }
      }
    },
  );

  server.tool(
    "intervals_get_activities",
    "Fetch multiple activities by comma-separated ids (e.g. 'i123,i456') in one call. Set intervals:true to include icu_intervals and icu_groups (the detected laps/segments) without a second round-trip per activity. Returns the same *_text companion fields as intervals_list_activities.",
    {
      ids: z.string().min(1).describe("Comma-separated activity ids"),
      intervals: z
        .boolean()
        .optional()
        .describe("Include interval data (icu_intervals and icu_groups fields)"),
      athlete_id: athleteIdField,
    },
    async ({ ids, intervals, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_activities");
      const qs = new URLSearchParams();
      if (intervals !== undefined) qs.set("intervals", String(intervals));
      const suffix = qs.toString() ? `?${qs}` : "";
      const [data, units] = await Promise.all([
        intervalsFetch(`/athlete/${target}/activities/${enc(ids)}${suffix}`),
        athleteUnits(target),
      ]);
      return ok(addActivitiesFormatted(data, units));
    },
  );

  server.tool(
    "intervals_search_activities",
    "Search activities by name (case-insensitive) or exact tag. Returns compact results (id, name, type, start_date). For date-range queries, use intervals_list_activities instead — this tool searches by text only. For richer fields (distance, duration, training load, etc.), use intervals_search_activities_full.",
    {
      q: z.string().min(1).describe("Search query (name substring or exact tag)"),
      limit: z
        .number()
        .int()
        .max(200)
        .optional()
        .describe("Max results to return — Intervals caps activity search at 200"),
      athlete_id: athleteIdField,
    },
    async ({ q, limit, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_search_activities");
      const qs = new URLSearchParams();
      qs.set("q", q);
      if (limit !== undefined) qs.set("limit", String(limit));
      const data = await intervalsFetch(`/athlete/${target}/activities/search?${qs}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_search_activities_full",
    "Search activities by name or tag, returning full activity records (distance, moving_time, icu_training_load, icu_ftp, average_speed, average_heartrate, etc.). Use this over intervals_search_activities when you need metrics, not just IDs. Still text-search only — for date-range filtering, use intervals_list_activities.",
    {
      q: z.string().min(1),
      limit: z
        .number()
        .int()
        .max(200)
        .optional()
        .describe("Max results to return — Intervals caps activity search at 200"),
      athlete_id: athleteIdField,
    },
    async ({ q, limit, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_search_activities_full");
      const qs = new URLSearchParams();
      qs.set("q", q);
      if (limit !== undefined) qs.set("limit", String(limit));
      const [data, units] = await Promise.all([
        intervalsFetch(`/athlete/${target}/activities/search-full?${qs}`),
        athleteUnits(target),
      ]);
      return ok(addActivitiesFormatted(data, units));
    },
  );

  server.tool(
    "intervals_search_activity_intervals",
    "Find activities containing detected intervals matching duration (minSecs..maxSecs) and intensity (minIntensity..maxIntensity, percent) criteria. Use it to locate past sessions with, say, 10-minute threshold reps. It searches detected intervals, not planned workout steps.",
    {
      minSecs: z.number().int().describe("Min interval duration (seconds)"),
      maxSecs: z.number().int().describe("Max interval duration (seconds)"),
      minIntensity: z.number().int().describe("Min intensity percentage"),
      maxIntensity: z.number().int().describe("Max intensity percentage"),
      type: z
        .enum(["AUTO", "POWER", "HR", "PACE"])
        .optional()
        .describe("Intensity target: AUTO, POWER, HR or PACE."),
      minReps: z.number().int().optional(),
      maxReps: z.number().int().optional(),
      limit: z.number().int().optional(),
      athlete_id: athleteIdField,
    },
    async (input) => {
      const { athlete_id, ...rest } = input;
      const qs = new URLSearchParams();
      const target = coachTarget(athlete_id, "intervals_search_activity_intervals");
      for (const [k, v] of Object.entries(rest)) {
        if (v !== undefined) qs.set(k, queryValue(k, v));
      }
      const data = await intervalsFetch(`/athlete/${target}/activities/interval-search?${qs}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activities_around",
    "Return activities recorded near a given activity (chronologically or geographically).",
    {
      activity_id: z.string().min(1).describe("The activity at the center"),
      route_id: z.number().int().optional().describe("Restrict to activities on this route"),
      limit: z.number().int().optional().describe("Max activities to return (default 30)"),
      athlete_id: athleteIdField,
    },
    async ({ activity_id, route_id, limit, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_activities_around");
      const qs = new URLSearchParams();
      qs.set("activity_id", activity_id);
      if (route_id !== undefined) qs.set("route_id", String(route_id));
      if (limit !== undefined) qs.set("limit", String(limit));
      const data = await intervalsFetch(`/athlete/${target}/activities-around?${qs}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_create_manual_activity",
    "Create a manual activity entry. " +
      "Common fields are documented in the body schema.",
    {
      body: z
        .object({ ...manualActivityCreateFields })
        .passthrough()
        .describe(
          "Manual activity fields. Common fields are listed; any " +
            "other field from the Activity schema in the Intervals.ICU " +
            "OpenAPI spec passes through unchanged.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_create_manual_activity");
      const data = await intervalsFetch(`/athlete/${target}/activities/manual`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_create_manual_activities_bulk",
    "Bulk-create multiple manual activities in one call. " +
      "Each activity takes the same fields as intervals_create_manual_activity.",
    {
      activities: z
        .array(z.object({ ...manualActivityCreateFields }).passthrough())
        .describe("Array of manual Activity objects."),
      athlete_id: athleteIdField,
    },
    async ({ activities, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_create_manual_activities_bulk");
      const data = await intervalsFetch(`/athlete/${target}/activities/manual/bulk`,
        { method: "POST", body: JSON.stringify(activities) },
      );
      return ok(data);
    },
  );

  // === Activity write (update / delete) ===

  server.tool(
    "intervals_update_activity",
    "Update a completed activity (name, gear, load, RPE, notes, type). Pass only the fields to change in the body; common fields are documented in the body schema and any other Activity field passes through as-is. Strava-sourced activities cannot be updated via the API and return a 422. To unpair from a planned event set paired_event_id to 0 (null is a no-op).",
    {
      activityId: z.string().min(1),
      // Shared field set (src/activity-body-schema.ts); a fresh object
      // is built per tool so a per-tool .describe() cannot leak across.
      body: z
        .object({ ...activityBodyFields })
        .passthrough()
        .describe(
          "Activity fields to update. Common fields are listed; any " +
            "other field from the Activity schema in the Intervals.ICU " +
            "OpenAPI spec passes through unchanged.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ activityId, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_activity");
      // Guard 1: flat gear_id never reaches Intervals — reject with the
      // correct shape up front.
      const shapeError = findActivityUpdateBodyError(body);
      if (shapeError) throw new Error(shapeError);
      // Guard 2: when a gear id is given, check it against the athlete's
      // own gear list before the PUT. A failed list fetch fails open —
      // the PUT goes ahead and Intervals decides.
      const gear = (body as Record<string, unknown>).gear;
      if (
        gear !== null &&
        typeof gear === "object" &&
        !Array.isArray(gear) &&
        (gear as Record<string, unknown>).id !== undefined
      ) {
        let gearList: unknown = null;
        let gearListOk = false;
        try {
          gearList = await intervalsFetch(`/athlete/${target}/gear`);
          gearListOk = true;
        } catch {
          // Fail open: do not block a legitimate update on a flaky lookup.
        }
        if (gearListOk) {
          const unknownGear = findUnknownGearId(body, gearList);
          if (unknownGear) throw new Error(unknownGear);
        }
      }
      const data = await intervalsFetch(`/activity/${enc(activityId)}`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_delete_activity",
    "Permanently delete a completed activity by id. There is no undo, so confirm the id with intervals_list_activities or intervals_get_activity first. Strava-sourced activities cannot be deleted via the API (422).",
    { activityId: z.string().min(1) },
    async ({ activityId }) => {
      const already = await deleteIdempotent(() =>
        intervalsFetch(`/activity/${enc(activityId)}`, { method: "DELETE" }),
      );
      return ok({ deleted: activityId, ...(already ? { already_deleted: true } : {}) });
    },
  );

  // === Activity sub-resources: efforts, curves, histograms, models ===

  server.tool(
    "intervals_get_activity_best_efforts",
    "Find best efforts in an activity for a given stream (e.g. 'watts', 'heartrate', 'velocity_smooth').",
    {
      activityId: z.string().min(1),
      stream: z.string().min(1).describe("Stream name to search"),
      duration: z.number().int().optional().describe("Effort duration (seconds)"),
      distance: z.number().optional().describe("Effort distance (meters)"),
      count: z.number().int().optional().describe("Number of efforts to return"),
      minValue: z.number().optional(),
      excludeIntervals: z.boolean().optional(),
      startIndex: z.number().int().optional(),
      endIndex: z.number().int().optional(),
    },
    async ({ activityId, ...input }) => {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(input)) {
        if (v !== undefined) qs.set(k, queryValue(k, v));
      }
      const data = await intervalsFetch(`/activity/${enc(activityId)}/best-efforts?${qs}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_gap_histogram",
    "Get the gradient-adjusted pace histogram for an activity.",
    { activityId: z.string().min(1) },
    async ({ activityId }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/gap-histogram`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_hr_curve",
    "Get the heart rate curve for an activity.",
    { activityId: z.string().min(1) },
    async ({ activityId }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/hr-curve`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_hr_histogram",
    "Get the heart rate histogram for an activity.",
    {
      activityId: z.string().min(1),
      bucketSize: z.number().int().optional().describe("Beats per bucket (default 5)"),
    },
    async ({ activityId, bucketSize }) => {
      const qs = new URLSearchParams();
      if (bucketSize !== undefined) qs.set("bucketSize", String(bucketSize));
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetch(`/activity/${enc(activityId)}/hr-histogram${suffix}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_hr_load_model",
    "Get the heart rate training load model for an activity.",
    { activityId: z.string().min(1) },
    async ({ activityId }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/hr-load-model`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_interval_stats",
    "Return interval-style stats for a sub-range of an activity stream. " +
      "An end_index past the end of the stream is clamped to the stream length.",
    {
      activityId: z.string().min(1),
      start_index: z.number().int(),
      end_index: z.number().int(),
    },
    async ({ activityId, start_index, end_index }) => {
      const fetchStats = (end: number) => {
        const qs = new URLSearchParams();
        qs.set("start_index", String(start_index));
        qs.set("end_index", String(end));
        return intervalsFetch(
          `/activity/${enc(activityId)}/interval-stats?${qs}`,
        );
      };
      try {
        return ok(await fetchStats(end_index));
      } catch (e) {
        // Intervals 422s instead of clamping an overshot end_index;
        // retry once with the stream length it names in the error.
        const clamped =
          e instanceof IntervalsHttpError && e.status === 422
            ? clampedEndIndexFromError(e.body)
            : null;
        if (clamped === null || clamped <= start_index || clamped >= end_index) {
          throw e;
        }
        return ok(await fetchStats(clamped));
      }
    },
  );

  server.tool(
    "intervals_get_activity_intervals",
    "Get the intervals (laps/work blocks) detected/configured for an activity.",
    { activityId: z.string().min(1) },
    async ({ activityId }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/intervals`);
      return ok(data);
    },
  );

  // Shared bulk interval write (issue #163): the three-phase sequence —
  // structure in one bulk call, type flips one at a time, labels last —
  // with collapse checks after each phase. The update tool and the
  // labeler both call this; the sequencing lives in exactly one place.
  // Returns the raw PUT response when no item carries a type, otherwise
  // the re-fetched interval list after all phases.
  // After a type flip or label write, the server re-analyzes and may
  // merge or drop artifact intervals (a zero-length [0-0] block, a tail
  // sliver past the last spec entry). A count change alone is not a
  // failure — what matters is that every interval the caller asked for
  // is still present at its position. Only a missing spec interval
  // aborts the sequence.
  server.tool(
    "intervals_update_activity_intervals",
    "Update intervals for an activity (merge by default, or replace all when `all=true`). " +
      "`type` (WORK or RECOVERY) and `label` are writable; when `type` is given, the tool writes the other fields in bulk first, then flips each type one at a time, then writes labels last, one interval at a time — a bulk label write would reset types to WORK, undoing the flips, and a type write reassigns ids and can wipe a label. Flips that would change nothing are skipped: a no-op type write can still trigger a server re-analysis that collapses the set. " +
      "Intervals reassign ids on every write — re-fetch after writing, never cache ids. " +
      "Custom intervals need full-rate streams; on manual or sparse-stream activities writes are accepted but silently dropped.",
    {
      activityId: z.string().min(1),
      all: z.boolean().optional().describe("Replace all existing intervals when true"),
      body: z
        .array(z.object(intervalBodyFields).strict())
        .describe(
          "ARRAY of interval objects — Intervals rejects a wrapping object with 400. " +
            "Minimal per item: start_index, end_index (plus id when updating an existing interval, label to name it, type WORK/RECOVERY to flip it); items carrying a type or a label must include start_index and end_index. " +
            "Derived metrics are recomputed server-side. `name` is rejected — use `label`.",
        ),
    },
    async ({ activityId, all, body }) => {
      validateActivityIntervalWrites(body);
      return ok(await applyBulkIntervalWritesWith(intervalsFetch, activityId, all, body));
    },
  );

  server.tool(
    "intervals_update_activity_interval",
    "Create or update a single interval within an activity. `type` (WORK or RECOVERY) and `label` are both writable; " +
      "when both are given, the tool writes the type first, re-fetches, then writes the label (a combined write would drop the label). " +
      "Intervals reassign ids on every write — re-fetch after writing, verify the result, and never cache ids.",
    {
      activityId: z.string().min(1),
      intervalId: z.number().int(),
      body: z
        .object(intervalBodyFields)
        .strict()
        .describe(
          "Interval fields: id, start_index, end_index, label, type (WORK or RECOVERY). " +
            "Derived metrics are recomputed server-side. `name` is rejected — use `label`.",
        ),
    },
    async ({ activityId, intervalId, body }) => {
      validateActivityIntervalWrites([body]);
      const steps = planSingleWrite(body);
      if (steps.length === 1) {
        const data = await intervalsFetch(`/activity/${enc(activityId)}/intervals/${enc(intervalId)}`,
          { method: "PUT", body: JSON.stringify(body) },
        );
        return ok(data);
      }
      // Two steps (type, then label): the type write reassigns the id, so
      // resolve the position first, then re-fetch to find the new id.
      const before = await fetchActivityIntervalsWith(intervalsFetch, activityId);
      const position = resolveIntervalPosition(body, intervalId, before);
      await intervalsFetch(`/activity/${enc(activityId)}/intervals/${enc(intervalId)}`,
        { method: "PUT", body: JSON.stringify(steps[0]) },
      );
      const after = await fetchActivityIntervalsWith(intervalsFetch, activityId);
      if (after.length !== before.length) {
        throw intervalError(
          "INTERVAL_SET_COLLAPSED",
          "The interval set changed size after the type write (server re-analysis collapsed it).",
          { activityId, before: before.length, after: after.length },
          "Re-run the bulk rebuild to restore the structure, then retry the type flip. Do not label a collapsed set.",
        );
      }
      const flipped = findIntervalByPosition(after, position.start_index, position.end_index);
      if (!flipped || typeof flipped.id !== "number") {
        throw intervalError(
          "INTERVAL_NOT_FOUND_AFTER_WRITE",
          "Could not find the interval to label by position after the type write.",
          { activityId, start_index: position.start_index, end_index: position.end_index },
          "Re-fetch the activity intervals and retry the label write against the current id.",
        );
      }
      const data = await intervalsFetch(`/activity/${enc(activityId)}/intervals/${enc(flipped.id)}`,
        { method: "PUT", body: JSON.stringify(steps[1]) },
      );
      return ok(data);
    },
  );
  server.tool(
    "intervals_label_activity_from_plan",
    "Label an activity's intervals from its linked planned workout, respecting the watch's laps. The activity's detected intervals (the laps the watch recorded — a lap press ends the current interval) are the structure: each lap gets the (type, label) of the plan step in the same position — the Nth lap is the Nth plan step — from the stored structured workout JSON. Time past the plan is always recovery — merged into the final recovery interval when the last plan step is recovery, otherwise a new recovery interval. When the activity has no detected intervals, the spec is built from the plan instead; unresolvable plans abort without writing. Labeling only runs when the detected interval count matches the plan step count within ±1 (reason count_mismatch otherwise) — ordinal matching is not trustworthy beyond that.",
    { activityId: z.string().min(1) , athlete_id: athleteIdField},
    async ({ activityId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_label_activity_from_plan");
      // Shared flow (module level) — the webhook fan-out calls the same
      // function with a server-side fetch.
      return ok(await runLabelActivityFromPlan(intervalsFetch, target, activityId));
    },
  );


  server.tool(
    "intervals_set_strength_load",
    "Calculate and fill in training load for a WeightTraining activity from its per-set RPE: session RPE is the mean of working sets (warmups and RPE-less sets excluded, rounded), load = session RPE x duration in minutes / 10 (Foster sRPE); writes icu_training_load and icu_rpe. For lifts that arrived without a load — Intervals.icu's native Hevy integration and Cadence set none — provided native strength data with RPE is on the activity. Fills only when load is unset by default; pass force to overwrite an existing load.",
    {
      activityId: z.string().min(1),
      force: z.boolean().optional().describe("Overwrite an existing icu_training_load instead of skipping. Default false."),
      athlete_id: athleteIdField,
    },
    async ({ activityId, force, athlete_id }) => {
      coachTarget(athlete_id, "intervals_set_strength_load");
      return ok(await runSetStrengthLoad(intervalsFetch, activityId, { force }));
    },
  );

  server.tool(
    "intervals_tag_activity_gear_from_plan",
    "Tag an activity with the gear named in its linked planned workout: when the stored structured workout JSON carries meta.gear_id (an Intervals gear id from intervals_list_gear, set at planning time), write it to the activity's gear, overwriting whatever the watch or sync assigned. Skips when there is no linked structured plan, no meta.gear_id, or the activity already carries that gear. The Settings 'Auto-tag activity gear' automation runs this automatically on upload; this tool is the manual/backfill path.",
    { activityId: z.string().min(1), athlete_id: athleteIdField },
    async ({ activityId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_tag_activity_gear_from_plan");
      return ok(await runTagActivityGearFromPlan(intervalsFetch, target, activityId));
    },
  );

  server.tool(
    "intervals_delete_activity_intervals",
    "Delete a set of intervals from an activity.",
    {
      activityId: z.string().min(1),
      // ARRAY of interval objects, mirroring intervals_update_activity_intervals.
      // Passthrough (not strict like the update tool): callers pass the
      // objects as returned by intervals_get_activity_intervals, which
      // carry derived fields beyond the writable set.
      body: z
        .array(z.object(intervalBodyFields).passthrough())
        .describe(
          "ARRAY of interval objects to delete — pass the objects as returned by intervals_get_activity_intervals (id identifies each interval). Intervals rejects a wrapping object with 400.",
        ),
    },
    async ({ activityId, body }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/delete-intervals`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_split_activity_interval",
    "Split an interval at the given stream index. " +
      "Precondition: the index must fall inside an existing WORK interval — " +
      "fetch intervals_get_activity_intervals first. " +
      "Splitting inside a whole-activity RECOVERY block returns 422.",
    {
      activityId: z.string().min(1),
      splitAt: z.number().int().describe("Stream index to split at"),
    },
    async ({ activityId, splitAt }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/split-interval?splitAt=${splitAt}`,
        { method: "PUT" },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_map",
    "Get GPS map data for an activity (latlngs, optional bounds, optional weather points).",
    {
      activityId: z.string().min(1),
      bounds: z
        .string()
        .optional()
        .describe("Comma-separated bounding box: left,top,right,bottom"),
      boundsOnly: z.boolean().optional(),
      weather: z.boolean().optional(),
    },
    async ({ activityId, bounds, boundsOnly, weather }) => {
      const qs = new URLSearchParams();
      if (bounds !== undefined) qs.set("bounds", bounds);
      if (boundsOnly !== undefined) qs.set("boundsOnly", String(boundsOnly));
      if (weather !== undefined) qs.set("weather", String(weather));
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetch(`/activity/${enc(activityId)}/map${suffix}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_list_activity_messages",
    "List comments/messages on an activity.",
    {
      activityId: z.string().min(1),
      sinceId: z.number().int().optional(),
      limit: z.number().int().optional(),
    },
    async ({ activityId, sinceId, limit }) => {
      const qs = new URLSearchParams();
      if (sinceId !== undefined) qs.set("sinceId", String(sinceId));
      if (limit !== undefined) qs.set("limit", String(limit));
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetch(`/activity/${enc(activityId)}/messages${suffix}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_create_activity_message",
    "Post a comment/message on an activity.",
    {
      activityId: z.string().min(1),
      body: z
        .object(activityMessageFields)
        .passthrough()
        .describe("Comment fields (NewActivityMsg)."),
    },
    async ({ activityId, body }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/messages`,
        { method: "POST", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_pace_curve",
    "Get the pace curve for an activity (optionally gradient-adjusted).",
    {
      activityId: z.string().min(1),
      gap: z.boolean().optional().describe("Return gradient-adjusted pace curve"),
    },
    async ({ activityId, gap }) => {
      const qs = new URLSearchParams();
      if (gap !== undefined) qs.set("gap", String(gap));
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetch(`/activity/${enc(activityId)}/pace-curve${suffix}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_pace_histogram",
    "Get the pace histogram for an activity.",
    { activityId: z.string().min(1) },
    async ({ activityId }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/pace-histogram`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_power_curve",
    "Get the power curve for an activity. Optionally apply a fatigue model (kj0/kj1) — only when the athlete has that model configured; requesting kj0/kj1 for an athlete without one returns 422, in which case retry without fatigue.",
    {
      activityId: z.string().min(1),
      fatigue: z
        .enum(fatigueModelValues)
        .optional()
        .describe("'kj0' or 'kj1' to apply a predefined fatigue model"),
    },
    async ({ activityId, fatigue }) => {
      const qs = new URLSearchParams();
      if (fatigue !== undefined) qs.set("fatigue", fatigue);
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetch(`/activity/${enc(activityId)}/power-curve${suffix}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_power_curves",
    "Get one or more power-style curves for an activity (defaults to watts, can include other streams or fatigue variants).",
    {
      activityId: z.string().min(1),
      types: z
        .string()
        .optional()
        .describe("Comma-separated stream types (default 'watts'). Common types: time, distance, latlng, altitude, velocity_smooth, heartrate, cadence, watts, temp, moving, grade_smooth, torque. Speed is 'velocity_smooth' — there is no 'speed' stream. Any other type is accepted too (activities can carry custom streams); check the activity's `stream_types` via intervals_get_activity to see what it has."),
      fatigue: z
        .union([z.array(z.enum(fatigueVariantValues)), z.string()])
        .optional()
        .describe(
          "Fatigue variants — an array (e.g. ['kj0']) or a comma-separated string ('normal,kj0').",
        ),
    },
    async ({ activityId, types, fatigue }) => {
      const qs = new URLSearchParams();
      if (types !== undefined) qs.set("types", types);
      if (fatigue !== undefined)
        qs.set(
          "fatigue",
          Array.isArray(fatigue) ? fatigue.join(",") : fatigue,
        );
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetch(`/activity/${enc(activityId)}/power-curves${suffix}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_power_histogram",
    "Get the power histogram for an activity.",
    {
      activityId: z.string().min(1),
      bucketSize: z.number().int().optional().describe("Watts per bucket (default 25)"),
    },
    async ({ activityId, bucketSize }) => {
      const qs = new URLSearchParams();
      if (bucketSize !== undefined) qs.set("bucketSize", String(bucketSize));
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetch(`/activity/${enc(activityId)}/power-histogram${suffix}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_power_spike_model",
    "Get the power-spike (anaerobic) model fit for an activity.",
    { activityId: z.string().min(1) },
    async ({ activityId }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/power-spike-model`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_power_vs_hr",
    "Get the power-vs-heart-rate scatter/decoupling data for an activity.",
    { activityId: z.string().min(1) },
    async ({ activityId }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/power-vs-hr`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_segments",
    "List segment efforts within an activity.",
    { activityId: z.string().min(1) },
    async ({ activityId }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/segments`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_streams",
    "Get raw stream data for an activity (e.g. watts, heartrate, latlng, time). " +
      `Streams longer than max_points (default ${DEFAULT_STREAM_MAX_POINTS}) are stride-downsampled and the result is wrapped with a note saying so; request only the types you need. Speed is velocity_smooth in m/s (there is no speed stream), and Strava-sourced activities cannot be read via the API (422).`,
    {
      activityId: z.string().min(1),
      types: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .transform((value) => {
          if (value === undefined) return undefined;
          // Assistants sometimes send a JSON-encoded array string
          // ('["time","watts"]') or a real array; Intervals wants
          // comma-separated. Normalize all three shapes.
          const raw = Array.isArray(value) ? value.join(",") : value.trim();
          const inner =
            raw.startsWith("[") && raw.endsWith("]") ? raw.slice(1, -1) : raw;
          return inner
            .split(",")
            .map((part) => part.trim().replace(/^["']|["']$/g, ""))
            .filter(Boolean)
            .join(",");
        })
        .describe("Comma-separated stream types (e.g. 'watts,heartrate,time'). Common types: time, distance, latlng, altitude, velocity_smooth, heartrate, cadence, watts, temp, moving, grade_smooth, torque. Speed is 'velocity_smooth' — there is no 'speed' stream. Any other type is accepted too (activities can carry custom streams); check the activity's `stream_types` via intervals_get_activity to see what it has."),
      includeDefaults: z
        .boolean()
        .optional()
        .describe("Include default streams alongside any specified in `types`"),
      max_points: z
        .number()
        .int()
        .min(100)
        .max(MAX_STREAM_MAX_POINTS)
        .optional()
        .describe(
          `Max points per stream before stride-downsampling (default ${DEFAULT_STREAM_MAX_POINTS}, max ${MAX_STREAM_MAX_POINTS}). Raise it only when full-rate data is genuinely needed.`,
        ),
    },
    async ({ activityId, types, includeDefaults, max_points }) => {
      const qs = new URLSearchParams();
      if (types !== undefined) qs.set("types", types);
      if (includeDefaults !== undefined) qs.set("includeDefaults", String(includeDefaults));
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetch(`/activity/${enc(activityId)}/streams${suffix}`,
      );
      const result = downsampleStreams(
        data,
        max_points ?? DEFAULT_STREAM_MAX_POINTS,
      );
      if (!result.downsampled) return ok(result.data);
      return ok({
        streams: result.data,
        note:
          `Streams downsampled by stride ${result.stride}: ` +
          `${result.originalPoints} points -> ${result.returnedPoints} per stream. ` +
          `Pass a larger max_points (up to ${MAX_STREAM_MAX_POINTS}) or fewer types for higher resolution.`,
        original_points: result.originalPoints,
        returned_points: result.returnedPoints,
        stride: result.stride,
      });
    },
  );

  server.tool(
    "intervals_update_activity_streams",
    "Replace or patch the raw streams of an activity. If your replacement changes the number of data points (rows), include the `time` stream too — Intervals rejects row-count changes without it (422: \"The time stream is required if the number of data points (rows) is changing\").",
    {
      activityId: z.string().min(1),
      streams: z
        .array(z.object(activityStreamFields).passthrough())
        .min(1)
        .describe("Array of `ActivityStream` objects — each `{ type, data, ... }`."),
    },
    async ({ activityId, streams }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/streams`, {
        method: "PUT",
        body: JSON.stringify(streams),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_time_at_hr",
    "Get time-in-heart-rate-zone breakdown for an activity.",
    { activityId: z.string().min(1) },
    async ({ activityId }) => {
      const data = await intervalsFetch(`/activity/${enc(activityId)}/time-at-hr`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_activity_weather_summary",
    "Get a weather summary for an activity (optionally for a sub-range).",
    {
      activityId: z.string().min(1),
      start_index: z.number().int().optional(),
      end_index: z.number().int().optional(),
      descr_config: z
        .string()
        .optional()
        .describe("Optional JSON-encoded configuration for the description field"),
    },
    async ({ activityId, start_index, end_index, descr_config }) => {
      const qs = new URLSearchParams();
      if (start_index !== undefined) qs.set("start_index", String(start_index));
      if (end_index !== undefined) qs.set("end_index", String(end_index));
      if (descr_config !== undefined) qs.set("descr_config", descr_config);
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetch(`/activity/${enc(activityId)}/weather-summary${suffix}`,
      );
      return ok(data);
    },
  );

  // === Wellness ===

  server.tool(
    "intervals_get_wellness",
    "Wellness entries (HRV, resting HR, sleep, weight, soreness, etc.) for a date range, one row per day keyed by date. Days with nothing entered or synced still appear with fitness/fatigue (ctl/atl) but no wellness fields, so check field presence before averaging. Weight is kg with a weight_text companion in the athlete's chosen unit; sleepSecs has sleep_text.",
    { ...DateRange, athlete_id: athleteIdField },
    async ({ oldest, newest, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_wellness");
      // The wellness endpoint takes yyyy-mm-dd only — a datetime 422s
      // ("expected yyyy-mm-dd"), so truncate after normalizing.
      const qs = new URLSearchParams({
        oldest: normalizeIntervalsDate(oldest),
        newest: normalizeIntervalsDate(newest),
      });
      const [data, units] = await Promise.all([
        intervalsFetch(`/athlete/${target}/wellness?${qs}`),
        athleteUnits(target),
      ]);
      return ok(addWellnessFormatted(data, units));
    },
  );

  server.tool(
    "intervals_get_wellness_for_date",
    "Get the wellness entry for a single date (YYYY-MM-DD), including that day's fitness/fatigue (ctl/atl). Fields the athlete did not enter or sync are absent rather than zero. For a range, use intervals_get_wellness.",
    { date: z.string().describe("YYYY-MM-DD") , athlete_id: athleteIdField},
    async ({ date, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_wellness_for_date");
      const [data, units] = await Promise.all([
        intervalsFetch(`/athlete/${target}/wellness/${enc(date)}`),
        athleteUnits(target),
      ]);
      return ok(addWellnessFormatted(data, units));
    },
  );

  server.tool(
    "intervals_log_wellness",
    "Create or update a wellness entry for a given date (YYYY-MM-DD). Pass any fields to set; omit to leave unchanged.",
    {
      date: z.string().describe("YYYY-MM-DD"),
      ...wellnessFields,
      athlete_id: athleteIdField,
    },
    async ({ date, athlete_id, ...fields }) => {
      const target = coachTarget(athlete_id, "intervals_log_wellness");
      const body = { id: date, ...fields };
      const data = await intervalsFetch(`/athlete/${target}/wellness/${date}`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_wellness",
    "Update one day's wellness entry; body.id is the date (YYYY-MM-DD) and only the fields passed change. Common fields are documented in the body schema; any other Wellness field passes through as-is. To create-or-update by date with named fields, intervals_log_wellness is the same write with a flatter shape.",
    {
      body: z
        .object({ id: z.string(), ...wellnessFields })
        .passthrough()
        .describe(
          "Wellness fields to update for the date in `id` (YYYY-MM-DD). See `Wellness` schema in the Intervals.ICU OpenAPI spec.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_wellness");
      const data = await intervalsFetch(`/athlete/${target}/wellness`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_wellness_bulk",
    "Bulk-update many wellness entries in one call.",
    {
      entries: z
        .array(z.object({ id: z.string(), ...wellnessFields }).passthrough())
        .describe(
          "Array of wellness entries — each needs `id` (the date, YYYY-MM-DD) plus any of the common fields (restingHR, hrv, weight, sleepSecs, sleepQuality, fatigue, stress, mood, motivation, soreness, comments); any other Wellness field passes through as-is.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ entries, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_wellness_bulk");
      const data = await intervalsFetch(`/athlete/${target}/wellness-bulk`, {
        method: "PUT",
        body: JSON.stringify(entries),
      });
      return ok(data);
    },
  );

  // === Events (existing + extras) ===

  server.tool(
    "intervals_list_events",
    "Calendar events (planned workouts, races, notes) in a date range. NOTE descriptions render as full Markdown; give each NOTE a stable external_id for retrieval. Windows overlap in UTC, so query a 1-day margin and filter by start_date_local. List responses above ~64KB truncate mid-JSON, so workout_doc is stripped unless include_workout_doc is true; fetch single events for full detail.",
    {
      ...DateRange,
      include_workout_doc: z
        .boolean()
        .optional()
        .describe(
          "Include the heavy nested workout_doc per event (zoneTimes, computed metrics). Default false (stripped).",
        ),
      category: z
        .array(z.enum(eventCategoryValues))
        .optional()
        .describe(
          "Only return events in these categories (e.g. ['NOTE']). Omit to return all categories.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ oldest, newest, include_workout_doc, category, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_list_events");
      const qs = new URLSearchParams({
        oldest: normalizeIntervalsDateTime(oldest),
        newest: normalizeIntervalsDateTime(newest),
      });
      if (category !== undefined) qs.set("category", category.join(","));
      const data = await intervalsFetch(
        `/athlete/${target}/events?${qs}`,
      );
      if (!Array.isArray(data)) return ok(data);
      return ok(
        data.map((e) => {
          if (e !== null && typeof e === "object") {
            const copy = { ...(e as Record<string, unknown>) };
            if (include_workout_doc !== true) delete copy.workout_doc;
            return attachWorkout(copy);
          }
          return e;
        }),
      );
    },
  );

  // Local datetimes accept a bare YYYY-MM-DD (treated as midnight), matching
  // the start_date_local behavior the API requires a time component for.
  const localDateTime = (desc: string) =>
    z
      .string()
      .transform((s) => {
        const normalized = normalizeIntervalsDateTime(s);
        return /^\d{4}-\d{2}-\d{2}$/.test(normalized)
          ? `${normalized}T00:00:00`
          : normalized;
      })
      .describe(desc);

  const EventInputShape = {
    start_date_local: localDateTime(
      "YYYY-MM-DDTHH:MM:SS. A bare YYYY-MM-DD is accepted and treated as midnight — use it for all-day NOTEs.",
    ),
    end_date_local: localDateTime(
      "YYYY-MM-DDTHH:MM:SS. Optional event end; a bare YYYY-MM-DD is accepted and treated as midnight. " +
        "Most useful for NOTEs spanning multiple days — omit for single-day notes and workouts.",
    ).optional(),
    color: z
      .string()
      .optional()
      .describe(
        "Calendar color for the event (e.g. 'red'). Omit to leave unchanged / use the default.",
      ),
    not_on_fitness_chart: z
      .boolean()
      .optional()
      .describe(
        "Exclude this event from the fitness chart. Most useful for NOTEs that should not affect fitness/fatigue curves.",
      ),
    indoor: z
      .boolean()
      .optional()
      .describe("Whether the event is indoors. Omit to leave unchanged."),
    hide_from_athlete: z
      .boolean()
      .optional()
      .describe("Hide this event from the athlete. Omit to leave unchanged."),
    tags: z
      .array(z.string())
      .optional()
      .describe(
        "Tags attached to the event. Omit to leave unchanged. Tag echo is confirmed by the live round-trip test.",
      ),
    category: z
      .enum(eventCategoryValues)
      .default("WORKOUT")
      .describe(
        "Event category. Defaults to WORKOUT. Race events (RACE_A, RACE_B, RACE_C) and TARGET events require a `type` (the race sport / the sport the target applies to) — Intervals rejects them without one.",
      ),
    name: z.string().min(1),
    description: z
      .string()
      .optional()
      .describe(
        "Free-text notes. Legacy path for structured workouts: prefer the `workout` JSON param, which renders DSL, stores the JSON in an HTML comment, and verifies the result. Raw DSL here is still parsed on CREATE and re-parsed on UPDATE. DSL reference: https://zonepace.cc/intervals-workout-format.",
      ),
    type: z
      .enum(sportTypeValues)
      .optional()
      .describe("Sport: 'Ride', 'Run', 'Swim', 'WeightTraining', 'Workout', etc. Must match `workout.sport` when passing a workout — type 'VirtualRide' needs sport 'VirtualRide', not 'Ride'; omit `type` to default it from workout.sport."),
    moving_time: z.number().int().optional().describe("Planned duration (seconds). On the structured-workout path (workout / workout_patch / caption), omit it — Intervals derives the duration from the workout; a value you pass is ignored."),
    icu_training_load: z
      .number()
      .int()
      .optional()
      .describe(
        "Planned training load (TSS). When omitted, Intervals auto-computes it from workout_doc using the athlete's primary load metric (load_order). For power-primary athletes it uses Normalized Power, which inflates 3-4x for workouts with sub-60s Z6+ steps; for those, CREATE first without a load, then set it via intervals_update_event (the override only sticks on UPDATE). HR/pace-primary loads (HRSS/rTSS) have no NP inflation, so the override is usually unnecessary there. " +
          "Estimate as TSS ≈ Σ(duration_s × IF²) ÷ 3600 × 100 with IF ≈ Z1 0.55, Z2 0.70, Z3 0.80, Z4 0.90, Z5 1.00, Z6 1.10, Z7 1.25. " +
          "Strength: Intervals never auto-computes load, so always pre-compute as Foster sRPE × planned_minutes ÷ 10 (60min @ RPE 8 → 48).",
      ),
    external_id: z
      .string()
      .optional()
      .describe(
        "Caller-supplied stable identifier (e.g. 'hevy-<workoutId>'). Hidden from the calendar UI; useful for sync idempotency. " +
          "Omit to leave unchanged; pass an empty string to clear (Intervals.icu treats JSON null as 'no change').",
      ),
    paired_activity_id: z
      .string()
      .optional()
      .describe(
        "Activity id to link this planned event to a completed activity. " +
          "Links the planned event to the actual workout so Intervals.icu shows them paired in the calendar UI. " +
          "Get the activity id from intervals_list_activities or intervals_search_activities.",
      ),
    workout_doc: z
      .object({
        duration: z.number().optional().describe("Total seconds (optional, computed if omitted)"),
        distance: z.number().optional().describe("Total meters (optional)"),
        description: z.string().optional(),
        steps: z.array(z.any()).describe(
          "Array of step objects: a single step or a repeat block. " +
          "Single step keys: duration (sec) OR distance (m), pick ONE, not both; power/hr/pace as { value, units }; cadence as { value, units: 'rpm' }; text (string, optional step label). " +
          "REPEAT BLOCK: { reps: N, steps: [...] }. ONE LEVEL OF NESTING ONLY, so emit sequential rep blocks for ladders. " +
          "UNITS: power '%ftp'|'w'|'z'|'power_zone'; hr '%hr'|'bpm'|'z'|'hr_zone'; pace '%pace'|'z'|'pace_zone' (value 1-7). " +
          "DO NOT include a 'type' field on input steps: the server adds warmup/cooldown booleans from step position, and supplying 'type' can silently return an empty workout_doc. " +
          "Manual steps do not populate the chart metrics, so the chart renders empty; prefer DSL or the `workout` param for chart-rendering workouts.",
        ),
      })
      .passthrough()
      .optional()
      .describe(
        "Structured workout as JSON (manual steps). Legacy escape hatch: prefer the `workout` JSON param or DSL in `description`. Manual steps store fine but render the chart empty (no computed metrics), and sending workout_doc.steps on UPDATE silently drops them. Match the target metric to workout_order (POWER_HR_PACE → power_zone, HR_POWER_PACE → hr_zone, PACE_HR_POWER → pace_zone).",
      ),
    gear_id: z
      .string()
      .regex(/^\d+$/, "gear_id must be a numeric Intervals gear id (see intervals_list_gear)")
      .optional()
      .describe(
        "Gear the paired activity should be tagged with on arrival (numeric Intervals gear id from intervals_list_gear) — applied by the Settings 'Auto-tag activity gear' automation or intervals_tag_activity_gear_from_plan. With `workout` it is stored as meta.gear_id; on race and other non-structured events (which reject workout JSON) it is stored as a meta comment in the description. This is the way to name race-day shoes on a RACE_A/B/C event.",
      ),
  };

  // Structured-workout JSON params (issue #164). Accepted as free-form JSON
  // in the tool schema and validated inside the handler with the versioned
  // zod schema, so errors carry the full issue list instead of the SDK's
  // generic schema error. A JSON string is also accepted and parsed (a
  // common agent mistake) with a clear error if it does not parse.
  const WorkoutParamsShape = {
    workout: z
      .union([z.record(z.string(), z.any()), z.string()])
      .optional()
      .describe(
        "PREFERRED for planned Run / Ride / Swim / Workout events: structured workout as JSON (v1). Before constructing a workout, call `intervals_get_workout_json_schema` for the exact shape \u2014 every step needs a populated target like {zone: 4} or {pct: 95}, never an empty {}. The server validates it, renders DSL into `description`, stores the JSON in an HTML comment, and re-fetches to verify duration/distance/step-count (mismatch = error); `meta.planned_load` is applied with a follow-up update. Mutually exclusive with `description` and `workout_doc`. " +
          "Rejected on race events (RACE_A, RACE_B, RACE_C) — Intervals does not parse workouts on race events; pass the workout as a raw DSL `description` instead. " +
          "Durations render in whole seconds — fractional durations round to the nearest second (2.5m renders as 150s, 90.5s as 91s). " +
          "Shape: {version: 1, sport, target_metric: 'power'|'hr'|'pace', sections: [{name, repeat?, steps: [{distance: {mi|km|m} | duration: {minutes|seconds|hours}, target, secondary_target?, type?: 'work'|'recovery', label?, cadence?, incline?}]}], meta?: {planned_load?, gear_id?, surface?}}. For treadmill execution set indoor: true and per-step incline percent (e.g. 1 warmup, 8 hill reps) — synced to Stryd when that sync is on; author steps with power zone/pct targets, since HR, no-target, absolute-watt, and pace-zone/pct steps cannot sync to Stryd and pace secondaries are dropped. meta.gear_id (numeric Intervals gear id from intervals_list_gear) names the gear the paired activity should be tagged with on arrival — applied by the Settings 'Auto-tag activity gear' automation or intervals_tag_activity_gear_from_plan. " +
          "Targets (one metric per workout): {zone: n|[lo,hi]|'SS'}, {pct: n|[lo,hi], pct_of?: 'lthr'|'max'}, {watts: n|[lo,hi]}, {pace: 'm:ss/mi'|'m:ss/km'|[a,b]}, {ramp: {from: {pct: n}|{watts: n}, to: {pct: n}|{watts: n}}} — e.g. {ramp: {from: {pct: 50}, to: {pct: 75}}}. Ramp ends are objects, never bare numbers; each end exactly one of pct/watts, single values (not ranges), both ends the same kind. No absolute BPM target (the DSL has none, use % LTHR / % MaxHR). " +
          "Secondary target (pace only): {pace_pct: n|[lo,hi]} or {pace_zone: n|[lo,hi]} on a step, alongside a power/HR primary — Intervals derives the step duration from the pace, e.g. {target: {pct: [65, 80]}, secondary_target: {pace_pct: 75}} renders '- 12mi 65-80% 75% Pace'. Requires target_metric 'power'|'hr'; not with a pace or ramp primary. Only one target reaches a watch, so the secondary fixes Intervals' duration/load, not watch guidance. " +
          "`type` defaults: Warmup/Cooldown → recovery; repeat first step → work, rest → recovery. `label` renders inline unless it contains {n} (repeat iteration, comment-only). " +
          "Every step needs a `target`, including recovery steps — give recovery steps the easy target for the workout's metric. " +
          "Step labels are plain words only — a name, not a description: no numbers, %, zones (Z1–Z7), or units (rpm, km/h, min, mi, W). Labels render inline in the step line and Intervals parses that line for structure, so any numeric or zone token is misread as a target or duration — write 'Spin-ups', not 'Spin 110rpm'; 'Near FTP', not '90% FTP'. Put cadence, power, and pace values in their structured fields, not in the label. " +
          "Full machine-readable schema: `intervals_get_workout_json_schema`.",
      ),
    caption: z
      .string()
      .optional()
      .describe(
        "Optional prose shown as the first paragraph of the description (verbatim — the parser ignores it). Only allowed with `workout` (create) or with `workout` / `workout_patch` / alone (update, re-rendering from the stored comment JSON). The caption is stored in the comment JSON so later updates without a new caption preserve it.",
      ),
  };

  const WorkoutPatchShape = {
    workout_patch: z
      .union([z.record(z.string(), z.any()), z.string()])
      .optional()
      .describe(
        "Partial update to the stored workout JSON (update only). Deep-merged into the comment JSON: objects merge by key; arrays merge by index ({} = no change, null = delete that element, extra elements append); a scalar present replaces; explicit null on an object key deletes it. The merged JSON is validated before writing. Requires the event to have a stored workout comment — otherwise use `workout`. Mutually exclusive with `workout` and `description`. " +
        "Rejected on race events (RACE_A, RACE_B, RACE_C) — Intervals does not parse workouts on race events. " +
          "Switching a target's kind (e.g. zone → pct) requires nulling the old key — {\"target\": {\"zone\": null, \"pct\": [87, 89], \"pct_of\": \"lthr\"}} — adding pct alone merges onto the zone and fails validation. Examples: change one step's zone — {\"sections\": [{}, {\"steps\": [{\"target\": {\"zone\": 5}}]}]}; change planned load only — {\"meta\": {\"planned_load\": 45}}; delete the cooldown section — {\"sections\": [{}, {}, null]}.",
      ),
  };

  // Hevy-routine scheduling params (issue #169, Part 1). `hevy_routine_id`
  // is a plain string (id or share URL) — the server fetches the routine
  // and validates it, so no zod schema is needed on the param itself.
  const HevyRoutineParamsShape = {
    hevy_routine_id: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Schedule a Hevy routine as a strength event: pass the routine id (or a Hevy routine share URL). The server fetches the routine from Hevy, renders the prescription (prose + Exercise/Sets/Per Set/Weight/Muscles table) into the description, and stores the full prescription JSON in an HTML comment. Mutually exclusive with `workout`, `workout_doc`, and `description`. `type` defaults to WeightTraining and `external_id` defaults to `hevy-<routineId>`. `caption` is allowed as the prose. Planned load (`icu_training_load`) and duration (`moving_time`) stay caller-provided. Requires Hevy connected. Only for your own schedule: it is rejected when athlete_id targets a coached athlete — pass a structured workout (workout) for them instead.",
      ),
  };

  // Cadence strength params. `cadence_strength` is the Cadence plan JSON
  // (same shape Cadence reads from a `<!-- cadence-strength: -->`
  // comment). There is no flag: the comment is written whenever a plan
  // is available — from `cadence_strength` when given, else derived
  // from `hevy_routine_id` when the user's Cadence sync setting is on
  // (Settings → Strength workouts → Cadence). The setting is the switch:
  // a Cadence user gets the comment on every strength event; anyone
  // else gets it only by passing `cadence_strength` explicitly.
  const CadenceParamsShape = {
    cadence_strength: z
      .union([z.record(z.string(), z.any()), z.string()])
      .optional()
      .describe(
        "Cadence strength plan as JSON ({cadence: 'strength', v: 1, exercises: [{name, sets: [{type?, reps?, seconds?, meters?, kg?}]}]}). Exercises may be name-only: the server resolves exercise id, measure, per_side and implements from the Cadence exercise library by exact name (find names with intervals_search_cadence_exercises); unknown or ambiguous names fail with closest candidates. Fully specified exercises ({exercise: {id, name}, measure, ...}) pass through as-is. Written as an HTML comment (`<!-- cadence-strength: {...} -->`) in the event description, so Cadence renders the planned strength workout without Hevy. With `hevy_routine_id` instead, the plan is derived from the routine whenever your Cadence sync setting is on.",
      ),
  };

  // Resolve the Cadence comment for a create_event call. Returns null
  // when nothing should be written. An explicit `cadence_strength`
  // always wins (it is a direct request — validated, then written,
  // regardless of the setting). Otherwise the plan is derived from the
  // Hevy routine prescription, but only when the user's Cadence sync
  // setting is on; setting on with nothing to derive from skips
  // silently — the setting is a default, not a per-call demand, so it
  // must never fail an event create.
  async function resolveCadenceComment(opts: {
    cadenceStrengthRaw?: unknown;
    getCadenceEnabled?: () => Promise<boolean>;
    loadCadenceMap?: () => Promise<CadenceMap>;
    prescription?: CadenceRoutineInput | null;
  }): Promise<{ comment: string; plan: CadencePlan } | null> {
    if (opts.cadenceStrengthRaw !== undefined) {
      const coerced = coerceWorkoutParam(opts.cadenceStrengthRaw, "cadence_strength");
      const parsed = CadencePlanInputSchema.safeParse(coerced);
      if (!parsed.success) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          `cadence_strength failed validation (${parsed.error.issues.length} issue${parsed.error.issues.length === 1 ? "" : "s"}).`,
          { issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) },
          "Pass a Cadence plan ({cadence: 'strength', v: 1, exercises: [{name, sets: [...]}]} — exercise id/measure are resolved from the name; find names via intervals_search_cadence_exercises. Or drop cadence_strength and pass hevy_routine_id to derive it.",
        );
      }
      // Name-only exercises resolve against the Cadence map; fully
      // specified ones (id + measure) pass through without a map load.
      const needsMap = parsed.data.exercises.some(
        (ex) => !ex.exercise?.id || !ex.measure,
      );
      const map = needsMap
        ? ((await opts.loadCadenceMap?.()) ?? CADENCE_MAP_SNAPSHOT)
        : CADENCE_MAP_SNAPSHOT;
      const resolved = resolveCadencePlanInput(parsed.data, map);
      if ("errors" in resolved) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          `cadence_strength exercise name resolution failed for ${resolved.errors.length} exercise(s).`,
          {
            errors: resolved.errors.map((e) => ({
              index: e.index,
              name: e.name,
              problem: e.problem,
              candidates: e.candidates.map((c) => ({
                id: c.id,
                name: c.name,
                measure: c.measure,
              })),
            })),
          },
          "Use an exact exercise name from the candidates (or intervals_search_cadence_exercises), or pass exercise.id + measure explicitly.",
        );
      }
      return {
        comment: cadencePlanComment(resolved.plan),
        plan: resolved.plan,
      };
    }
    if (!opts.prescription) return null;
    const enabled = (await opts.getCadenceEnabled?.()) ?? false;
    if (!enabled) return null;
    const map = (await opts.loadCadenceMap?.()) ?? CADENCE_MAP_SNAPSHOT;
    const plan = renderCadencePlanFromRoutine(opts.prescription, map);
    return { comment: cadencePlanComment(plan), plan };
  }

  server.tool(
    "intervals_search_cadence_exercises",
    "Search the Cadence exercise library by name (exact, prefix, then substring matches) to plan strength workouts for Cadence without Hevy. Returns each exercise's Cadence id, name, measure, and per_side/implements when applicable. Use the exact name in intervals_create_event's cadence_strength plan (id/measure resolve server-side), or pass the id explicitly. Exercise data by Wavio (wavio.co/exercises), CC BY-SA 4.0.",
    {
      query: z
        .string()
        .describe("Exercise name or fragment, e.g. 'squat' or 'bench press'. Empty browses the catalog head."),
      limit: z
        .number()
        .int()
        .min(1)
        .max(50)
        .optional()
        .describe("Max results (default 20)."),
    },
    async ({ query, limit }) => {
      const map =
        (await opts?.loadCadenceMap?.()) ?? CADENCE_MAP_SNAPSHOT;
      const exercises = searchCadenceExercises(map, query, limit ?? 20);
      return ok({
        query,
        count: exercises.length,
        exercises,
        attribution:
          "Exercise data by Wavio (https://wavio.co/exercises/), CC BY-SA 4.0.",
      });
    },
  );

  server.tool(
    "intervals_create_event",
    "Create a calendar event (planned workout, race, note). For a planned workout with structure, pass it as structured JSON via `workout` (+ optional `caption`); the server renders DSL, stores the JSON in an HTML comment, and verifies the result. Raw DSL in `description` still works. " +
      "For strength, pass `hevy_routine_id` to schedule a Hevy routine directly (the server fetches it, renders the prescription table, and stores the prescription JSON in an HTML comment; `type` defaults to WeightTraining). " +
      "For strength events, the Cadence plan is stored as an HTML comment automatically when your Cadence sync setting is on (Settings → Strength workouts → Cadence): with `hevy_routine_id` the plan is derived from the routine; pass `cadence_strength` explicitly when you already have the plan JSON. " +
      "Categories: WORKOUT, RACE_A, RACE_B, RACE_C, NOTE, PLAN, HOLIDAY, SICK, INJURED, SET_EFTP, FITNESS_DAYS, SEASON_START, TARGET, SET_FITNESS. NOTEs have no `type`, and their descriptions render Markdown. Race events (RACE_A/B/C) and TARGET events require a `type` — pass the race sport explicitly.",
    {
      ...EventInputShape,
      ...WorkoutParamsShape,
      ...HevyRoutineParamsShape,
      ...CadenceParamsShape,
      athlete_id: athleteIdField,
    },
    async (input) => {
      const {
        workout: workoutRaw,
        caption: captionInput,
        hevy_routine_id: hevyRoutineIdRaw,
        cadence_strength: cadenceStrengthRaw,
        gear_id: gearId,
        athlete_id,
        ...rest
      } = input;
      let caption = captionInput;
      // gear_id param: with a structured workout it becomes
      // meta.gear_id; otherwise (race events reject workout JSON) it
      // rides as a meta comment in the description.
      let workoutWithGear = workoutRaw;
      if (gearId !== undefined && workoutRaw !== undefined) {
        const injected = injectGearId(
          coerceWorkoutParam(workoutRaw, "workout"),
          gearId,
        );
        if (!injected) {
          throw workoutError(
            "WORKOUT_VALIDATION",
            "gear_id conflicts with workout.meta.gear_id.",
            { gear_id: gearId },
            "Pass the gear in one place only.",
          );
        }
        workoutWithGear = injected;
      }
      const effectiveGearId =
        gearId ??
        (workoutRaw !== undefined
          ? planGearId(coerceWorkoutParam(workoutRaw, "workout"))
          : null);
      const target = coachTarget(athlete_id, "intervals_create_event");
      if (effectiveGearId) {
        await assertGearIdExists(intervalsFetch, target, effectiveGearId);
      }
      // Race/TARGET events require a sport type (Intervals 422s
      // otherwise). hevy_routine_id and workout.sport default the type,
      // so only reject when nothing will supply one.
      const categoryTypeError = eventCategoryTypeError(
        rest.category,
        rest.type,
        hevyRoutineIdRaw !== undefined || workoutRaw !== undefined,
      );
      if (categoryTypeError) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          categoryTypeError,
          { category: rest.category },
          "Pass `type` (e.g. 'Run', 'Ride', 'Swim') alongside the category.",
        );
      }
      // A Hevy routine belongs to the caller's Hevy account — it cannot
      // be scheduled on a coached athlete's calendar. Reject before any
      // Hevy fetch so the error is the descriptive one, not a fetch
      // failure.
      if (
        isCoachTarget(athlete_id, athlete()) &&
        hevyRoutineIdRaw !== undefined
      ) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          hevyRoutineNotForCoachMessage(),
          { athlete_id: target, has_hevy_routine_id: true },
          "Schedule the routine on your own calendar, or pass a structured workout (workout) for the coached athlete.",
        );
      }
      // --- Hevy-routine path (issue #169, Part 1) ---
      if (hevyRoutineIdRaw !== undefined) {
        if (workoutRaw !== undefined) {
          throw workoutError(
            "WORKOUT_VALIDATION",
            "hevy_routine_id and workout are mutually exclusive.",
            { has_hevy_routine_id: true, has_workout: true },
            "Pass either hevy_routine_id (schedule a Hevy routine) or workout (structured JSON), not both.",
          );
        }
        if (rest.description !== undefined) {
          throw workoutError(
            "WORKOUT_VALIDATION",
            "hevy_routine_id and description are mutually exclusive.",
            { has_hevy_routine_id: true, has_description: true },
            "Pass either hevy_routine_id (the server renders the description) or description, not both.",
          );
        }
        if (rest.workout_doc !== undefined) {
          throw workoutError(
            "WORKOUT_VALIDATION",
            "hevy_routine_id and workout_doc are mutually exclusive.",
            { has_hevy_routine_id: true, has_workout_doc: true },
            "Pass either hevy_routine_id or workout_doc, not both.",
          );
        }
        if (
          rest.type !== undefined &&
          rest.type.toLowerCase() !== "weighttraining"
        ) {
          throw workoutError(
            "WORKOUT_VALIDATION",
            `hevy_routine_id schedules a strength event, but type is '${rest.type}'.`,
            { type: rest.type },
            "Omit type to default it to WeightTraining, or pass type 'WeightTraining'.",
          );
        }
        if (!getHevyApiKey) {
          throw workoutError(
            "WORKOUT_VALIDATION",
            "hevy_routine_id requires Hevy to be connected.",
            { has_hevy_getter: false },
            "Connect Hevy, then reconnect this MCP session so the Hevy tools (and this path) become available.",
          );
        }
        const routineId = extractHevyRoutineId(hevyRoutineIdRaw);
        const { prescription, weightUnit } = await fetchHevyRoutinePrescription(
          await getHevyApiKey(),
          routineId,
        );
        const { description, stored } = renderHevyRoutineDescription(
          prescription,
          weightUnit,
          caption,
        );
        const cadence = await resolveCadenceComment({
          cadenceStrengthRaw,
          getCadenceEnabled: opts?.getCadenceEnabled,
          loadCadenceMap: opts?.loadCadenceMap,
          prescription,
        });
        // Planned load and duration stay caller-provided (passed through
        // in `rest`); the routine does not derive them.
        const payload: Record<string, unknown> = {
          ...rest,
          type: rest.type ?? "WeightTraining",
          description: [
            description,
            cadence?.comment,
            gearId ? withGearMetaComment(undefined, gearId) : undefined,
          ]
            .filter(Boolean)
            .join("\n\n"),
          external_id: rest.external_id ?? `hevy-${routineId}`,
        };
        const created = (await intervalsFetchWorkout(
          `/athlete/${target}/events`,
          { method: "POST", body: JSON.stringify(payload) },
          "create",
        )) as Record<string, unknown>;
        const eventId = created.id;
        if (eventId === undefined || eventId === null) {
          throw workoutError(
            "WORKOUT_VERIFY_MISMATCH",
            "Intervals created the event but returned no id — cannot verify it.",
            { created: JSON.stringify(created).slice(0, 1000) },
            "Find the event by its external_id and verify it manually.",
          );
        }
        const fetched = (await intervalsFetchWorkout(
          `/athlete/${target}/events/${enc(eventId as string | number)}`,
          {},
          "verify re-fetch",
          eventId as string | number,
        )) as Record<string, unknown>;
        const verified = verifyHevyRoutineEvent(
          fetched,
          stored,
          eventId as string | number,
        );
        return ok({
          ...fetched,
          hevy_routine: stored,
          verified,
          ...(cadence ? { cadence_strength: cadence.plan } : {}),
        });
      }
      // Caption on a non-workout event (NOTE etc.): there is no workout
      // to caption, so the caption IS the prose — map it to description
      // instead of rejecting (Dec 29, 2026; was "caption requires a
      // workout"). Caption + description together is ambiguous: reject.
      if (
        caption !== undefined &&
        workoutRaw === undefined &&
        hevyRoutineIdRaw === undefined
      ) {
        if (rest.description !== undefined) {
          throw workoutError(
            "WORKOUT_VALIDATION",
            "caption cannot be combined with a raw description.",
            { has_caption: true, has_description: true },
            "Pass one or the other — on a non-workout event the caption becomes the description.",
          );
        }
        rest.description = caption;
        caption = undefined;
      }
      if (workoutRaw === undefined && caption === undefined) {
        const cadence = await resolveCadenceComment({
          cadenceStrengthRaw,
          getCadenceEnabled: opts?.getCadenceEnabled,
          loadCadenceMap: opts?.loadCadenceMap,
          prescription: null,
        });
        const plainDescription = [
          gearId
            ? withGearMetaComment(rest.description, gearId)
            : rest.description,
          cadence?.comment,
        ]
          .filter(Boolean)
          .join("\n\n");
        const data = await intervalsFetch(`/athlete/${target}/events`, {
          method: "POST",
          body: JSON.stringify(
            plainDescription
              ? { ...rest, description: plainDescription }
              : rest,
          ),
        });
        // Usage logging (no behavior change): count legacy-path creates
        // so we can see how many clients still use the old tool
        // description. Classification only — no arg values are logged
        // (see src/create-event-logging.ts). Only fires on success.
        const createdId = (data as { id?: unknown } | null)?.id;
        for (const kind of classifyIntervalsCreateCall({
          description: rest.description,
          workout_doc: rest.workout_doc,
          workout: workoutRaw,
          hevy_routine_id: hevyRoutineIdRaw,
          type: rest.type,
          hevyConnected: getHevyApiKey !== undefined,
        })) {
          log.info("events/create", {
            athleteId: target,
            eventId: String(createdId ?? "?"),
            kind,
          });
        }
        // attachWorkout so a cadence_strength plan written above is
        // echoed back parsed, like the Hevy/structured paths.
        return ok(attachWorkout(data));
      }
      // --- Structured-workout path (issue #164) ---
      if (caption !== undefined && workoutRaw === undefined) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          "caption requires a workout.",
          { has_caption: true, has_workout: false },
          "Pass workout with caption, or drop caption.",
        );
      }
      if (workoutRaw !== undefined && rest.description !== undefined) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          "description and workout are mutually exclusive.",
          { has_description: true, has_workout: true },
          "Pass either description (raw DSL) or workout (structured JSON), not both.",
        );
      }
      if (workoutRaw !== undefined && rest.workout_doc !== undefined) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          "workout and workout_doc are mutually exclusive.",
          { has_workout: true, has_workout_doc: true },
          "Pass either workout (structured JSON, rendered to DSL) or workout_doc (manual steps), not both.",
        );
      }
      // Race events never get their DSL parsed into a workout_doc
      // (verified Nov 25, 2026) — reject up front, before parsing.
      assertStructuredWorkoutAllowedForCategory(rest.category);
      // A stored workout JSON carries a top-level `caption` the input schema
      // rejects — lift it out and use it when no separate caption was passed
      // (Nov 18, 2026: feeding get_event output back into create failed).
      const lifted = liftCaptionFromWorkout(
        coerceWorkoutParam(workoutWithGear, "workout"),
      );
      const parsed = parseWorkoutJson(lifted.workout);
      const captionToUse = caption ?? lifted.caption;
      if (
        rest.type !== undefined &&
        parsed.sport.toLowerCase() !== rest.type.toLowerCase()
      ) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          `workout sport '${parsed.sport}' conflicts with event type '${rest.type}'.`,
          { sport: parsed.sport, type: rest.type },
          "Make them match, or omit type to default it from workout.sport.",
        );
      }
      // moving_time is silently dropped from the payload below — Intervals
      // derives it from the workout (Nov 18, 2026).
      const plannedLoad = parsed.meta?.planned_load;
      if (
        plannedLoad !== undefined &&
        rest.icu_training_load !== undefined &&
        rest.icu_training_load !== plannedLoad
      ) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          `icu_training_load (${rest.icu_training_load}) conflicts with meta.planned_load (${plannedLoad}).`,
          {
            icu_training_load: rest.icu_training_load,
            planned_load: plannedLoad,
          },
          "Pass one load source, or make them agree.",
        );
      }
      const normalized = normalizeWorkout(parsed);
      const { description, stored } = renderWorkoutDescription(
        normalized,
        captionToUse,
      );
      const cadence = await resolveCadenceComment({
        cadenceStrengthRaw,
        getCadenceEnabled: opts?.getCadenceEnabled,
        loadCadenceMap: opts?.loadCadenceMap,
        prescription: null,
      });
      const descriptionToSend = cadence
        ? `${description}\n\n${cadence.comment}`
        : description;
      const payload: Record<string, unknown> = {
        ...rest,
        type: rest.type ?? parsed.sport,
        description: descriptionToSend,
        external_id:
          rest.external_id ?? stableExternalId(stored, rest.start_date_local),
      };
      // When a planned load will be applied as a follow-up, don't send a
      // load on create — the server's NP-based estimate silently overrides
      // it for sub-60s Z6+ steps anyway.
      // moving_time is derived from the workout by Intervals — drop any
      // caller-supplied value so re-passing the full bundle just works.
      delete payload.moving_time;
      if (plannedLoad !== undefined) delete payload.icu_training_load;
      // meta.surface 'treadmill' implies the event's Indoor flag (the
      // Stryd sync scope gate) unless the caller set indoor explicitly.
      if (payload.indoor === undefined && parsed.meta?.surface === "treadmill") {
        payload.indoor = true;
      }
      const created = (await intervalsFetchWorkout(
        `/athlete/${target}/events`,
        { method: "POST", body: JSON.stringify(payload) },
        "create",
      )) as Record<string, unknown>;
      const eventId = created.id;
      if (eventId === undefined || eventId === null) {
        throw workoutError(
          "WORKOUT_VERIFY_MISMATCH",
          "Intervals created the event but returned no id — cannot verify it.",
          { created: JSON.stringify(created).slice(0, 1000) },
          "Find the event by its external_id and verify it manually.",
        );
      }
      const fetched = (await intervalsFetchWorkout(
        `/athlete/${target}/events/${enc(eventId as string | number)}`,
        {},
        "verify re-fetch",
        eventId as string | number,
      )) as Record<string, unknown>;
      const verified = await verifyWorkoutEventWithRetry({
        fetched,
        refetch: () =>
          intervalsFetchWorkout(
            `/athlete/${target}/events/${enc(eventId as string | number)}`,
            {},
            "verify refetch (retry)",
            eventId as string | number,
          ),
        workout: stored,
        eventId: eventId as string | number,
        description: descriptionToSend,
        onRefetch: ({ error }) =>
          log.info(
            "verify/refetch",
            { eventId: eventId as string | number },
            verifyRefetchNote(error, input),
          ),
      });
      let finalEvent = fetched;
      if (plannedLoad !== undefined) {
        finalEvent = await applyPlannedLoad(fetched, plannedLoad, target);
      }
      return ok({
        ...finalEvent,
        workout: stored,
        verified,
        ...(cadence ? { cadence_strength: cadence.plan } : {}),
      });
    },
  );

  // Manual Hevy → Intervals sync (same shared function the Hevy webhook
  // calls — see src/hevy-intervals-sync.ts). Use it to backfill a Hevy
  // workout that predates the webhook, or to re-sync one after a Hevy
  // edit. Creates a manual WeightTraining activity when no matching
  // activity exists, else enriches the match (description, kg_lifted,
  // RPE, training load on sync-owned activities). The Cadence stamp
  // follows the /settings toggle — there is no per-call override.
  // Only the caller's own Hevy workout — a coach cannot sync a coached
  // athlete's Hevy account.
  if (opts?.syncHevyWorkout) {
    const syncHevyWorkout = opts.syncHevyWorkout;
    server.tool(
      "hevy_sync_workout_to_intervals",
      "Convert a Hevy workout into an Intervals.icu strength activity (manual backfill / re-sync). Creates a manual WeightTraining activity when no matching activity exists, else enriches the match with the workout structure (description), kg_lifted, session RPE and training load (load only on sync-owned activities). Idempotent via external_id hevy-<workoutId>. When Cadence sync is on (the /settings toggle), also stamps the CadenceStrength custom field with the done sets rendered via the checked Hevy→Cadence map, so Cadence renders the logged sets.",
      {
        workoutId: z
          .string()
          .min(1)
          .describe("Hevy workout id (UUID, e.g. from hevy_list_workouts or hevy_get_workout)."),
      },
      async ({ workoutId }) => ok(await syncHevyWorkout(workoutId)),
    );
  }

  server.tool(
    "intervals_update_event",
    "Update an existing calendar event by id; omitted fields are left unchanged. Re-pass the full bundle on every update (`start_date_local`, `name`, `type`/`category`, `moving_time`, `icu_training_load`) or Intervals recalculates `moving_time` to a junk value (except on the structured-workout path, where Intervals derives it from the workout and any value you pass is ignored); fetch the current event first if unsure (`start_date_local` and `name` are required). " +
      "For structural changes use `workout` (full re-render), `workout_patch` (deep-merge patch), or DSL lines in `description` (re-parsed on update); sending `workout_doc.steps` on UPDATE silently drops the steps. Explicit `icu_training_load` sticks on UPDATE; on CREATE the server overwrites it with its own auto-compute. " +
      "Re-pass `category: 'NOTE'` when updating NOTEs, or Intervals defaults them back to WORKOUT. Never follow a workout update with a description update: description and workout are mutually destructive, and a description write wipes the structured workout — put prose in caption instead. " +
      "For a Cadence strength plan, pass `cadence_strength` (same name-only shape as intervals_create_event; null removes the plan): the stored comment is replaced in place, prose preserved, optionally with `caption` as replacement prose. Mutually exclusive with workout/workout_patch/description.",
    {
      eventId: z.coerce.string().min(1).describe("Calendar event id (numeric ids are coerced to string)"),
      ...EventInputShape,
      ...WorkoutParamsShape,
      ...WorkoutPatchShape,
      cadence_strength: z
        .union([z.record(z.string(), z.any()), z.string(), z.null()])
        .optional()
        .describe(
          "Replace the event's Cadence strength plan (same shape as intervals_create_event: name-only exercises resolve server-side), or null to remove it. Prose is preserved unless caption replaces it. WeightTraining events only; mutually exclusive with workout, workout_patch, and description.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ eventId, athlete_id, ...input }) => {
      const target = coachTarget(athlete_id, "intervals_update_event");
      const {
        workout: workoutRaw,
        workout_patch: patchRaw,
        caption,
        gear_id: gearId,
        cadence_strength: cadenceStrengthRaw,
        ...rest
      } = input;
      const updateGearId =
        gearId ??
        (workoutRaw !== undefined
          ? planGearId(coerceWorkoutParam(workoutRaw, "workout"))
          : patchRaw !== undefined
            ? planGearId(coerceWorkoutParam(patchRaw, "workout_patch"))
            : null);
      if (updateGearId) {
        await assertGearIdExists(intervalsFetch, target, updateGearId);
      }
      if (cadenceStrengthRaw !== undefined) {
        // Cadence plan replace/remove: rewrite only the comment in the
        // description, preserving prose (caption replaces prose).
        if (
          workoutRaw !== undefined ||
          patchRaw !== undefined ||
          rest.description !== undefined ||
          rest.workout_doc !== undefined
        ) {
          throw workoutError(
            "WORKOUT_VALIDATION",
            "cadence_strength is mutually exclusive with workout, workout_patch, description, and workout_doc.",
            {
              has_workout: workoutRaw !== undefined,
              has_workout_patch: patchRaw !== undefined,
              has_description: rest.description !== undefined,
            },
            "Pass cadence_strength (optionally with caption as replacement prose), or edit the description directly.",
          );
        }
        const current = (await intervalsFetch(
          `/athlete/${target}/events/${enc(eventId)}`,
        )) as Record<string, unknown>;
        const effectiveType =
          rest.type ??
          (typeof current.type === "string" ? current.type : undefined);
        if (
          effectiveType !== undefined &&
          effectiveType.toLowerCase() !== "weighttraining"
        ) {
          throw workoutError(
            "WORKOUT_VALIDATION",
            `cadence_strength plans strength, but this event's type is '${effectiveType}'.`,
            { event_id: eventId, type: effectiveType },
            "Only WeightTraining events carry a Cadence plan.",
          );
        }
        if (
          extractWorkoutFromDescription(
            typeof current.description === "string"
              ? current.description
              : undefined,
          )
        ) {
          throw workoutError(
            "WORKOUT_VALIDATION",
            "This event has a structured workout; a cadence_strength update writes the description and would wipe it.",
            { event_id: eventId },
            "Use workout_patch for structured workouts; cadence_strength is for strength events.",
          );
        }
        const cadence =
          cadenceStrengthRaw === null
            ? null
            : await resolveCadenceComment({
                cadenceStrengthRaw,
                loadCadenceMap: opts?.loadCadenceMap,
              });
        const baseProse =
          caption ??
          withCadencePlanComment(
            typeof current.description === "string"
              ? current.description
              : undefined,
            null,
          );
        let description = withCadencePlanComment(
          baseProse,
          cadence?.plan ?? null,
        );
        if (gearId !== undefined) {
          description = withGearMetaComment(description, gearId);
        }
        const data = await intervalsFetch(
          `/athlete/${target}/events/${enc(eventId)}`,
          {
            method: "PUT",
            body: JSON.stringify({ ...rest, description }),
          },
        );
        const fetched = (await intervalsFetch(
          `/athlete/${target}/events/${enc(eventId)}`,
        )) as Record<string, unknown>;
        const fetchedDescription =
          typeof fetched.description === "string"
            ? fetched.description
            : undefined;
        const storedPlan = extractCadencePlan(fetchedDescription);
        const expected = cadence?.plan ?? null;
        if (JSON.stringify(storedPlan) !== JSON.stringify(expected)) {
          throw workoutError(
            "WORKOUT_VERIFY_MISMATCH",
            "Cadence plan did not round-trip on update.",
            {
              event_id: eventId,
              expected: JSON.stringify(expected),
              stored: JSON.stringify(storedPlan),
            },
            "Fetch the event and check its description comment.",
          );
        }
        const hevyRoutine =
          extractHevyRoutinePrescription(fetchedDescription);
        return ok({
          ...(attachWorkout(fetched) as Record<string, unknown>),
          verified: { cadence_strength: true },
          ...(hevyRoutine
            ? {
                warning:
                  "This event also carries a Hevy routine prescription; its table may now disagree with the Cadence plan.",
              }
            : {}),
        });
      }
      if (
        workoutRaw === undefined &&
        patchRaw === undefined &&
        caption === undefined
      ) {
        // gear_id on a plain update: set/replace the meta comment in
        // the description (fetching the current one when the caller
        // didn't pass a new description, so prose survives).
        let body: Record<string, unknown> = rest;
        if (gearId !== undefined) {
          let description = rest.description;
          if (description === undefined) {
            const current = (await intervalsFetch(
              `/athlete/${target}/events/${enc(eventId)}`,
            )) as Record<string, unknown>;
            // A structured plan carries gear in meta.gear_id — a
            // description write would wipe the workout. Direct the
            // caller to workout_patch instead.
            if (extractWorkoutFromDescription(current.description)) {
              throw workoutError(
                "WORKOUT_VALIDATION",
                "This event has a structured workout; gear_id cannot ride a description update (it would wipe the workout).",
                { event_id: eventId },
                "Pass workout_patch {meta: {gear_id: \"...\"}} instead.",
              );
            }
            description =
              typeof current.description === "string"
                ? current.description
                : undefined;
          }
          body = { ...rest, description: withGearMetaComment(description, gearId) };
        }
        const data = await intervalsFetch(`/athlete/${target}/events/${enc(eventId)}`,
          { method: "PUT", body: JSON.stringify(body) },
        );
        return ok(data);
      }
      // --- Structured-workout path (issue #164) ---
      if (workoutRaw !== undefined && patchRaw !== undefined) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          "workout and workout_patch are mutually exclusive.",
          { has_workout: true, has_workout_patch: true },
          "Pass either workout (full replacement) or workout_patch (deep merge), not both.",
        );
      }
      if (
        rest.description !== undefined &&
        (workoutRaw !== undefined || patchRaw !== undefined)
      ) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          "description is mutually exclusive with workout and workout_patch.",
          { has_description: true },
          "Pass either description (raw DSL) or workout / workout_patch (structured JSON), not both.",
        );
      }
      if (caption !== undefined && rest.description !== undefined) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          "caption cannot be combined with a raw description.",
          { has_caption: true, has_description: true },
          "Pass caption with workout / workout_patch, or edit the description directly.",
        );
      }
      if (
        (workoutRaw !== undefined || patchRaw !== undefined) &&
        rest.workout_doc !== undefined
      ) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          "workout / workout_patch are mutually exclusive with workout_doc.",
          { has_workout_doc: true },
          "Pass structured JSON or workout_doc, not both.",
        );
      }
      // Race events never get their DSL parsed into a workout_doc
      // (verified Nov 25, 2026) — reject up front, before any I/O.
      // rest.category is the post-update category (zod defaults it to
      // WORKOUT when omitted).
      assertStructuredWorkoutAllowedForCategory(rest.category);
      // moving_time is ignored on this path — the bundle builder below
      // excludes it and Intervals derives it from the workout, so a
      // caller-supplied value is silently dropped (Nov 18, 2026).
      const current = (await intervalsFetchWorkout(
        `/athlete/${target}/events/${enc(eventId)}`,
        {},
        "fetch current event",
        eventId,
      )) as Record<string, unknown>;
      const prevStored = extractWorkoutFromDescription(current.description);
      let stored: StoredWorkoutJson;
      let captionToUse = caption;
      if (workoutRaw !== undefined) {
        let workoutInput: unknown = workoutRaw;
        if (gearId !== undefined) {
          const injected = injectGearId(
            coerceWorkoutParam(workoutRaw, "workout"),
            gearId,
          );
          if (!injected) {
            throw workoutError(
              "WORKOUT_VALIDATION",
              "gear_id conflicts with workout.meta.gear_id.",
              { gear_id: gearId },
              "Pass the gear in one place only.",
            );
          }
          workoutInput = injected;
        }
        const lifted = liftCaptionFromWorkout(
          coerceWorkoutParam(workoutInput, "workout"),
        );
        const parsed = parseWorkoutJson(lifted.workout);
        stored = normalizeWorkout(parsed);
        if (captionToUse === undefined)
          captionToUse = lifted.caption ?? prevStored?.caption;
      } else if (patchRaw !== undefined) {
        if (prevStored === null) {
          throw workoutError(
            "WORKOUT_NO_STORED_JSON",
            `Event ${eventId} has no stored workout JSON — workout_patch cannot apply.`,
            { event_id: eventId },
            "Send a full workout first, or edit the description directly.",
          );
        }
        const merged = applyWorkoutPatch(
          prevStored,
          gearId !== undefined
            ? { ...(coerceWorkoutParam(patchRaw, "workout_patch") as Record<string, unknown>),
                meta: { ...(((coerceWorkoutParam(patchRaw, "workout_patch") as Record<string, unknown>).meta as Record<string, unknown> | undefined) ?? {}), gear_id: gearId } }
            : coerceWorkoutParam(patchRaw, "workout_patch"),
        );
        const mergedParsed = storedWorkoutJsonSchema.safeParse(merged);
        if (!mergedParsed.success) {
          throw workoutError(
            "WORKOUT_PATCH",
            `The merged workout JSON failed validation (${mergedParsed.error.issues.length} issue${mergedParsed.error.issues.length === 1 ? "" : "s"}).`,
            { issues: formatZodIssues(merged, mergedParsed.error.issues) },
            "Fix the patch so the merged workout is valid — nothing was written.",
          );
        }
        stored = normalizeWorkout(mergedParsed.data);
        if (captionToUse === undefined) captionToUse = stored.caption;
      } else {
        // Caption-only update.
        if (prevStored === null) {
          // No structured workout (NOTE etc.): the caption is the prose,
          // so it becomes the description (Dec 29, 2026). Plain PUT of
          // the caller's fields + description; gear meta comment rides
          // along when gear_id was passed.
          const body: Record<string, unknown> = {
            ...rest,
            description:
              gearId !== undefined
                ? withGearMetaComment(caption, gearId)
                : caption,
          };
          const data = await intervalsFetch(
            `/athlete/${target}/events/${enc(eventId)}`,
            { method: "PUT", body: JSON.stringify(body) },
          );
          return ok(data);
        }
        // Re-rendering the stored workout would fail verification on a
        // race event just like a fresh workout would.
        assertStructuredWorkoutAllowedForCategory(rest.category);
        stored = normalizeWorkout(prevStored);
        if (gearId !== undefined) {
          stored = { ...stored, meta: { ...stored.meta, gear_id: gearId } };
        }
      }
      if (captionToUse === undefined) captionToUse = stored.caption;
      if (
        rest.type !== undefined &&
        stored.sport.toLowerCase() !== rest.type.toLowerCase()
      ) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          `workout sport '${stored.sport}' conflicts with event type '${rest.type}'.`,
          { sport: stored.sport, type: rest.type },
          "Make them match, or omit type to default it from workout.sport.",
        );
      }
      const plannedLoad = stored.meta?.planned_load;
      if (
        plannedLoad !== undefined &&
        rest.icu_training_load !== undefined &&
        rest.icu_training_load !== plannedLoad
      ) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          `icu_training_load (${rest.icu_training_load}) conflicts with meta.planned_load (${plannedLoad}).`,
          {
            icu_training_load: rest.icu_training_load,
            planned_load: plannedLoad,
          },
          "meta.planned_load comes from the event's stored workout JSON — you may not have passed it in this call. Omit icu_training_load to keep the stored load, match it, or change workout.meta.planned_load via workout/workout_patch.",
        );
      }
      const { description, stored: finalStored } = renderWorkoutDescription(
        stored,
        captionToUse,
      );
      const bundle = eventPutBundle(current);
      // Caller-supplied fields win over the fetched bundle (except the
      // rendered description and the derived moving_time, which Intervals
      // derives from the new workout_doc).
      for (const [k, v] of Object.entries(rest)) {
        if (
          v !== undefined &&
          k !== "description" &&
          k !== "moving_time" &&
          k !== "icu_training_load"
        ) {
          bundle[k] = v;
        }
      }
      if (rest.icu_training_load !== undefined) {
        bundle.icu_training_load = rest.icu_training_load;
      }
      bundle.description = description;
      bundle.type = rest.type ?? stored.sport;
      if (rest.indoor === undefined && stored.meta?.surface === "treadmill") {
        bundle.indoor = true;
      }
      await intervalsFetchWorkout(
        `/athlete/${target}/events/${enc(eventId)}`,
        { method: "PUT", body: JSON.stringify(bundle) },
        "update",
        eventId,
      );
      const fetched = (await intervalsFetchWorkout(
        `/athlete/${target}/events/${enc(eventId)}`,
        {},
        "verify re-fetch",
        eventId,
      )) as Record<string, unknown>;
      const verified = await verifyWorkoutEventWithRetry({
        fetched,
        refetch: () =>
          intervalsFetchWorkout(
            `/athlete/${target}/events/${enc(eventId)}`,
            {},
            "verify refetch (retry)",
            eventId,
          ),
        workout: finalStored,
        eventId,
        description,
        onRefetch: ({ error }) =>
          log.info(
            "verify/refetch",
            { eventId },
            verifyRefetchNote(error, { eventId, athlete_id, ...input }),
          ),
      });
      let finalEvent = fetched;
      if (
        plannedLoad !== undefined &&
        (fetched.icu_training_load as number | undefined) !== plannedLoad
      ) {
        finalEvent = await applyPlannedLoad(fetched, plannedLoad, target);
      }
      return ok({ ...finalEvent, workout: finalStored, verified });
    },
  );

  server.tool(
    "intervals_delete_event",
    "Permanently delete a planned calendar event (workout, race, note) by numeric id; there is no undo. Pass the id as a string (e.g. \"127846599\"); raw numbers are coerced. This deletes the plan only — a completed activity paired to it is untouched (see intervals_delete_activity).",
    { eventId: z.coerce.string().min(1), athlete_id: athleteIdField },
    async ({ eventId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_delete_event");
      const already = await deleteIdempotent(() =>
        intervalsFetch(`/athlete/${target}/events/${enc(eventId)}`, {
          method: "DELETE",
        }),
      );
      return ok({ deleted: eventId, ...(already ? { already_deleted: true } : {}) });
    },
  );

  server.tool(
    "intervals_get_event",
    "Fetch a single calendar event by numeric id. If the event was created with the `workout` JSON param, the stored workout is returned as a `workout` field; if it was created with `hevy_routine_id`, the stored prescription is returned as a `hevy_routine` field (both extracted from the HTML comment in the description).",
    { eventId: z.number().int(), athlete_id: athleteIdField },
    async ({ eventId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_event");
      const data = await intervalsFetch(`/athlete/${target}/events/${enc(eventId)}`,
      );
      return ok(attachWorkout(data));
    },
  );

  server.tool(
    "intervals_download_event",
    "Download a calendar event's workout file (defaults to JSON; pass ext like '.zwo', '.mrc' to get other formats — a non-JSON response is returned as raw text).",
    {
      eventId: z.number().int(),
      ext: z
        .string()
        .optional()
        .describe("Extension including dot (e.g. '.zwo'); empty for default JSON"),
      athlete_id: athleteIdField,
    },
    async ({ eventId, ext, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_download_event");
      // Intervals rejects a bare /download with 422 "Unknown extension []" —
      // default to .json when ext is omitted/empty, and tolerate a missing dot.
      const trimmed = ext?.trim() ?? "";
      const suffix = trimmed === "" ? ".json" : trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
      const data = await intervalsFetch(`/athlete/${target}/events/${enc(eventId)}/download${suffix}`,
        {},
        { rawOnParseError: true },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_mark_event_done",
    "Mark a planned event as completed.",
    { eventId: z.number().int() , athlete_id: athleteIdField},
    async ({ eventId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_mark_event_done");
      const data = await intervalsFetch(`/athlete/${target}/events/${enc(eventId)}/mark-done`,
        { method: "POST" },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_events_in_range",
    "Apply the same update to all events in a date range. Only hide_from_athlete and athlete_cannot_edit can be updated (per the Intervals API).",
    {
      oldest: z.string().describe("Local date (ISO-8601), oldest event to update (an offset or Z suffix is stripped to local wall time)"),
      newest: z.string().describe("Local date (ISO-8601), newest event (inclusive; an offset or Z suffix is stripped to local wall time)"),
      body: z
        .object(eventRangeUpdateFields)
        .strict()
        .describe(
          "Flags to apply to every event in the range. Only these two fields are applied by Intervals; anything else is rejected.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ oldest, newest, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_events_in_range");
      const qs = new URLSearchParams({
        oldest: normalizeIntervalsDateTime(oldest),
        newest: normalizeIntervalsDateTime(newest),
      });
      const data = await intervalsFetch(`/athlete/${target}/events?${qs}`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_delete_events_in_range",
    "Delete all events in a date range matching the given categories (and optional creator).",
    {
      oldest: z.string().describe("Local date (ISO-8601), oldest event to delete (an offset or Z suffix is stripped to local wall time)"),
      newest: z.string().optional().describe("Local date (ISO-8601), newest event (inclusive; an offset or Z suffix is stripped to local wall time)"),
      createdById: z.string().optional().describe("Only delete events created by this athlete id"),
      category: z
        .union([z.array(z.enum(eventCategoryValues)), z.string()])
        .describe(
          "Event categories to delete — an array (e.g. ['WORKOUT','NOTE']) or a comma-separated string ('WORKOUT,NOTE').",
        ),
      athlete_id: athleteIdField,
    },
    async ({ oldest, newest, createdById, category, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_delete_events_in_range");
      const qs = new URLSearchParams();
      qs.set("oldest", normalizeIntervalsDateTime(oldest));
      // A JSON-array string ('["WORKOUT"]') is not a documented shape, but
      // callers send it; parse it to the comma-separated form instead of
      // passing the literal text through (Intervals 422s on it).
      let categoryParam: string;
      if (Array.isArray(category)) {
        categoryParam = category.join(",");
      } else {
        try {
          const parsed: unknown = JSON.parse(category);
          categoryParam = Array.isArray(parsed)
            ? parsed.map(String).join(",")
            : category;
        } catch {
          categoryParam = category;
        }
      }
      qs.set("category", categoryParam);
      if (newest !== undefined) qs.set("newest", normalizeIntervalsDateTime(newest));
      if (createdById !== undefined) qs.set("createdById", createdById);
      const data = await intervalsFetch(`/athlete/${target}/events?${qs}`, {
        method: "DELETE",
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_apply_plan",
    "Apply a library training plan to the athlete's calendar starting at start_date_local (a full datetime, not a bare date), copying its workouts onto the calendar. The plan carries no load scaling — progression is baked into the plan's workouts. Applying again duplicates events unless the previous application is removed first.",
    {
      body: z
        .object(applyPlanFields)
        .passthrough()
        .describe("Plan application fields (ApplyPlanDTO)."),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_apply_plan");
      const data = await intervalsFetch(`/athlete/${target}/events/apply-plan`,
        { method: "POST", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_apply_plan_changes",
    "Apply pending plan-driven changes to existing events on the athlete's calendar.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_apply_plan_changes");
      const data = await intervalsFetch(`/athlete/${target}/apply-plan-changes`,
        { method: "PUT" },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_create_events_bulk",
    "Bulk create or upsert events. Set a stable `external_id` on every event, or a retry silently duplicates the calendar instead of deduplicating (upsert requires it). " +
      "All events are validated before any are written — one invalid event rejects the whole batch with nothing written, so fix the flagged events and retry the full batch. " +
      "Per-event `workout` / `caption` / `hevy_routine_id` work as in `intervals_create_event`; apply any `meta.planned_load` override per event with `intervals_update_event` afterwards.",
    {
      events: z
        .array(
          z
            .object({
              ...EventInputShape,
              ...WorkoutParamsShape,
              ...HevyRoutineParamsShape,
              // NOTE: no WorkoutPatchShape — bulk rejects workout_patch
              // explicitly in the handler below.
            })
            .passthrough(),
        )
        .describe(
          "Array of `Event` objects (see OpenAPI spec). `category` defaults to WORKOUT per event — pass NOTE / RACE_A / RACE_B explicitly when that's what the event is; race and TARGET events also require a `type`. For retry-safe upsert, every event must carry a stable `external_id`.",
        ),
      upsert: z
        .boolean()
        .optional()
        .describe("Update events with matching external_id created by the same athlete. REQUIRES external_id set on every event in the payload, otherwise the call is rejected."),
      upsertOnUid: z
        .boolean()
        .optional()
        .describe("Update events with matching uid instead of creating new ones. REQUIRES uid set on every event in the payload, otherwise the call is rejected."),
      updatePlanApplied: z
        .boolean()
        .optional()
        .describe("Tag all created/updated events with the same new plan_applied value"),
      athlete_id: athleteIdField,
    },
    async ({ events, upsert, upsertOnUid, updatePlanApplied, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_create_events_bulk");
      // --- Structured-workout params per event (issue #164) ---
      // Validate + render ALL events first: a bad workout fails the whole
      // call before anything is written.
      type PreparedEvent = {
        index: number;
        payload: Record<string, unknown>;
        workout?: StoredWorkoutJson;
        hevyRoutine?: HevyRoutinePrescription;
        description?: string;
      };
      const prepared: PreparedEvent[] = [];
      const validationErrors: { index: number; error: string }[] = [];
      const validatedGearIds = new Set<string>();
      // A for loop, not forEach — the Hevy branch below awaits the routine fetch.
      for (const [i, e] of events.entries()) {
        const ev = e as Record<string, unknown>;
        const workoutRaw = ev.workout;
        const gearId = ev.gear_id as string | undefined;
        const bulkGearId =
          gearId ??
          (workoutRaw !== undefined
            ? planGearId(coerceWorkoutParam(workoutRaw, "workout"))
            : null);
        const caption = ev.caption;
        const patchRaw = ev.workout_patch;
        const hevyRoutineIdRaw = ev.hevy_routine_id;
        try {
          // Race/TARGET events require a sport type — same client-side
          // check as intervals_create_event, collected per event so one
          // bad event rejects the batch before anything is written.
          const categoryTypeError = eventCategoryTypeError(
            ev.category as string | undefined,
            ev.type as string | undefined,
            hevyRoutineIdRaw !== undefined || workoutRaw !== undefined,
          );
          if (categoryTypeError) {
            throw workoutError(
              "WORKOUT_VALIDATION",
              categoryTypeError,
              { index: i, category: ev.category },
              "Pass `type` (e.g. 'Run', 'Ride', 'Swim') alongside the category.",
            );
          }
          if (bulkGearId && !validatedGearIds.has(bulkGearId)) {
            await assertGearIdExists(intervalsFetch, target, bulkGearId);
            validatedGearIds.add(bulkGearId);
          }
          // --- Hevy-routine path: same rules as intervals_create_event ---
          if (hevyRoutineIdRaw !== undefined) {
            // A Hevy routine belongs to the caller's Hevy account — it
            // cannot be scheduled on a coached athlete's calendar.
            if (isCoachTarget(athlete_id, athlete())) {
              throw workoutError(
                "WORKOUT_VALIDATION",
                hevyRoutineNotForCoachMessage(),
                {
                  index: i,
                  athlete_id: target,
                  has_hevy_routine_id: true,
                },
                "Schedule the routine on your own calendar, or pass a structured workout (workout) for the coached athlete.",
              );
            }
            if (workoutRaw !== undefined) {
              throw workoutError(
                "WORKOUT_VALIDATION",
                "hevy_routine_id and workout are mutually exclusive.",
                { index: i, has_hevy_routine_id: true, has_workout: true },
                "Pass either hevy_routine_id (schedule a Hevy routine) or workout (structured JSON), not both.",
              );
            }
            if (patchRaw !== undefined) {
              throw workoutError(
                "WORKOUT_VALIDATION",
                "workout_patch is only valid on intervals_update_event, not bulk create.",
                { index: i },
                "Drop workout_patch, or create the event first and patch it with intervals_update_event.",
              );
            }
            if (ev.description !== undefined) {
              throw workoutError(
                "WORKOUT_VALIDATION",
                "hevy_routine_id and description are mutually exclusive.",
                {
                  index: i,
                  has_hevy_routine_id: true,
                  has_description: true,
                },
                "Pass either hevy_routine_id (the server renders the description) or description, not both.",
              );
            }
            if (ev.workout_doc !== undefined) {
              throw workoutError(
                "WORKOUT_VALIDATION",
                "hevy_routine_id and workout_doc are mutually exclusive.",
                {
                  index: i,
                  has_hevy_routine_id: true,
                  has_workout_doc: true,
                },
                "Pass either hevy_routine_id or workout_doc, not both.",
              );
            }
            if (
              ev.type !== undefined &&
              String(ev.type).toLowerCase() !== "weighttraining"
            ) {
              throw workoutError(
                "WORKOUT_VALIDATION",
                `hevy_routine_id schedules a strength event, but type is '${ev.type}'.`,
                { index: i, type: ev.type },
                "Omit type to default it to WeightTraining, or pass type 'WeightTraining'.",
              );
            }
            if (!getHevyApiKey) {
              throw workoutError(
                "WORKOUT_VALIDATION",
                "hevy_routine_id requires Hevy to be connected.",
                { index: i, has_hevy_getter: false },
                "Connect Hevy, then reconnect this MCP session so the Hevy tools (and this path) become available.",
              );
            }
            const routineId = extractHevyRoutineId(String(hevyRoutineIdRaw));
            let prescription: HevyRoutinePrescription;
            let weightUnit: string;
            try {
              ({ prescription, weightUnit } =
                await fetchHevyRoutinePrescription(
                  await getHevyApiKey(),
                  routineId,
                ));
            } catch (err) {
              // The Hevy fetch throws a plain Error on HTTP failures —
              // convert it so the batch collects it per event like any
              // other validation failure.
              if (isWorkoutError(err)) throw err;
              throw workoutError(
                "WORKOUT_VALIDATION",
                `Hevy routine ${routineId} could not be fetched (${(err as Error).message}).`,
                { index: i, routine_id: routineId },
                "Check the routine ID (or share URL) and that Hevy is connected, then retry.",
              );
            }
            const { description, stored } = renderHevyRoutineDescription(
              prescription,
              weightUnit,
              caption as string | undefined,
            );
            // Planned load and duration stay caller-provided (passed
            // through in `ev`); the routine does not derive them.
            const payload: Record<string, unknown> = {
              ...ev,
              type: ev.type ?? "WeightTraining",
              description: gearId
                ? withGearMetaComment(description, gearId)
                : description,
              external_id: ev.external_id ?? `hevy-${routineId}`,
            };
            delete payload.hevy_routine_id;
            delete payload.workout;
            delete payload.caption;
            delete payload.gear_id;
            prepared.push({
              index: i,
              payload,
              hevyRoutine: stored,
              description,
            });
            continue;
          }
          if (
            workoutRaw === undefined &&
            caption === undefined &&
            patchRaw === undefined
          ) {
            const payload = { ...ev };
            delete payload.gear_id;
            if (gearId) {
              payload.description = withGearMetaComment(
                ev.description as string | undefined,
                gearId,
              );
            }
            prepared.push({ index: i, payload });
            continue;
          }
          if (patchRaw !== undefined) {
            throw workoutError(
              "WORKOUT_VALIDATION",
              "workout_patch is only valid on intervals_update_event, not bulk create.",
              { index: i },
              "Drop workout_patch, or create the event first and patch it with intervals_update_event.",
            );
          }
          if (caption !== undefined && workoutRaw === undefined) {
            throw workoutError(
              "WORKOUT_VALIDATION",
              "caption requires a workout.",
              { index: i },
              "Pass workout with caption, or drop caption.",
            );
          }
          if (workoutRaw !== undefined && ev.description !== undefined) {
            throw workoutError(
              "WORKOUT_VALIDATION",
              "description and workout are mutually exclusive.",
              { index: i },
              "Pass either description (raw DSL) or workout (structured JSON), not both.",
            );
          }
          if (workoutRaw !== undefined && ev.workout_doc !== undefined) {
            throw workoutError(
              "WORKOUT_VALIDATION",
              "workout and workout_doc are mutually exclusive.",
              { index: i },
              "Pass either workout (structured JSON) or workout_doc (manual steps), not both.",
            );
          }
          // Race events never get their DSL parsed into a workout_doc
          // (verified Nov 25, 2026). Thrown inside the per-event try, so
          // it is collected like any other validation failure and the
          // whole batch is rejected with nothing written.
          assertStructuredWorkoutAllowedForCategory(
            ev.category as string | undefined,
          );
          let bulkWorkout: unknown = workoutRaw;
          if (gearId !== undefined) {
            const injected = injectGearId(
              coerceWorkoutParam(workoutRaw, "workout"),
              gearId,
            );
            if (!injected) {
              throw workoutError(
                "WORKOUT_VALIDATION",
                "gear_id conflicts with workout.meta.gear_id.",
                { index: i, gear_id: gearId },
                "Pass the gear in one place only.",
              );
            }
            bulkWorkout = injected;
          }
          const lifted = liftCaptionFromWorkout(
            coerceWorkoutParam(bulkWorkout, "workout"),
          );
          const parsed = parseWorkoutJson(lifted.workout);
          if (
            ev.type !== undefined &&
            parsed.sport.toLowerCase() !== String(ev.type).toLowerCase()
          ) {
            throw workoutError(
              "WORKOUT_VALIDATION",
              `workout sport '${parsed.sport}' conflicts with event type '${ev.type}'.`,
              { index: i, sport: parsed.sport, type: ev.type },
              "Make them match, or omit type to default it from workout.sport.",
            );
          }
          // moving_time is silently dropped from the payload below — Intervals
          // derives it from the workout (Nov 18, 2026).
          const plannedLoad = parsed.meta?.planned_load;
          if (
            plannedLoad !== undefined &&
            ev.icu_training_load !== undefined &&
            ev.icu_training_load !== plannedLoad
          ) {
            throw workoutError(
              "WORKOUT_VALIDATION",
              `icu_training_load (${ev.icu_training_load}) conflicts with meta.planned_load (${plannedLoad}).`,
              {
                index: i,
                icu_training_load: ev.icu_training_load,
                planned_load: plannedLoad,
              },
              "Pass one load source, or make them agree.",
            );
          }
          const normalized = normalizeWorkout(parsed);
          const { description, stored } = renderWorkoutDescription(
            normalized,
            (caption ?? lifted.caption) as string | undefined,
          );
          const payload: Record<string, unknown> = {
            ...ev,
            type: ev.type ?? parsed.sport,
            description,
            external_id:
              ev.external_id ??
              stableExternalId(stored, String(ev.start_date_local)),
          };
          delete payload.workout;
          delete payload.caption;
          // moving_time is derived from the workout by Intervals — drop
          // any caller-supplied value so re-passing the full bundle works.
          delete payload.moving_time;
          if (plannedLoad !== undefined) delete payload.icu_training_load;
          if (payload.indoor === undefined && parsed.meta?.surface === "treadmill") {
            payload.indoor = true;
          }
          prepared.push({ index: i, payload, workout: stored, description });
        } catch (err) {
          if (isWorkoutError(err)) {
            validationErrors.push({ index: i, error: (err as Error).message });
          } else {
            throw err;
          }
        }
      }
      if (validationErrors.length > 0) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          `Bulk create rejected: ${validationErrors.length} event(s) failed workout validation.`,
          { event_errors: validationErrors },
          "Fix the flagged events and retry — nothing was written.",
        );
      }
      const payloads = prepared.map((p) => p.payload);
      if (upsert === true) {
        const missing: number[] = [];
        payloads.forEach((e, i) => {
          const v = (e as Record<string, unknown>).external_id;
          if (typeof v !== "string" || v.length === 0) missing.push(i);
        });
        if (missing.length > 0) {
          throw new Error(
            `intervals_create_events_bulk: upsert:true requires external_id on every event (Intervals matches upserts by external_id). ` +
              `Missing/empty external_id on event indices: ${missing.join(", ")}. ` +
              `Set a stable external_id per event and retry, or drop upsert and dedupe manually.`,
          );
        }
      }
      if (upsertOnUid === true) {
        const missing: number[] = [];
        payloads.forEach((e, i) => {
          const v = (e as Record<string, unknown>).uid;
          if (typeof v !== "string" || v.length === 0) missing.push(i);
        });
        if (missing.length > 0) {
          throw new Error(
            `intervals_create_events_bulk: upsertOnUid:true requires uid on every event. ` +
              `Missing/empty uid on event indices: ${missing.join(", ")}.`,
          );
        }
      }
      const qs = new URLSearchParams();
      if (upsert !== undefined) qs.set("upsert", String(upsert));
      if (upsertOnUid !== undefined) qs.set("upsertOnUid", String(upsertOnUid));
      if (updatePlanApplied !== undefined)
        qs.set("updatePlanApplied", String(updatePlanApplied));
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetchWorkout(
        `/athlete/${target}/events/bulk${suffix}`,
        { method: "POST", body: JSON.stringify(payloads) },
        "bulk create",
      );
      // Usage logging (no behavior change): count legacy-path bulk creates
      // the same way single creates are counted (see
      // src/create-event-logging.ts). Only fires after a successful POST;
      // skipped on upsert, where a matched event is an update, not a create.
      for (const entry of bulkCreateLogEntries({
        events: prepared,
        created: data,
        upsert: upsert === true || upsertOnUid === true,
        hevyConnected: getHevyApiKey !== undefined,
      })) {
        log.info("events/create", {
          athleteId: target,
          eventId: entry.eventId,
          kind: entry.kind,
        });
      }
      // Verify each workout- and Hevy-created event (re-fetch by id) and
      // apply planned loads. Other events pass through untouched.
      const workoutPrepared = prepared.filter((p) => p.workout !== undefined);
      const hevyPrepared = prepared.filter(
        (p) => p.hevyRoutine !== undefined,
      );
      if (workoutPrepared.length === 0 && hevyPrepared.length === 0)
        return ok(data);
      let created: Record<string, unknown>[] = Array.isArray(data)
        ? (data as Record<string, unknown>[])
        : [];
      if (!Array.isArray(data)) {
        // Unexpected response shape — fall back to listing the prepared
        // date range and matching by external_id.
        const dates = [...workoutPrepared, ...hevyPrepared]
          .map((p) => String(p.payload.start_date_local ?? "").slice(0, 10))
          .filter(Boolean)
          .sort();
        if (dates.length > 0) {
          const listed = (await intervalsFetchWorkout(
            `/athlete/${target}/events?oldest=${dates[0]}&newest=${dates[dates.length - 1]}`,
            {},
            "bulk verify list",
          )) as unknown;
          if (Array.isArray(listed)) {
            created = listed as Record<string, unknown>[];
          }
        }
      }
      const verifyFailures: { event_id: unknown; error: string }[] = [];
      const loadFailures: { event_id: unknown; error: string }[] = [];
      const verifiedByExternalId = new Map<string, VerifiedSummary>();
      for (const p of workoutPrepared) {
        const extId = p.payload.external_id as string;
        const createdEvent = created.find((c) => c.external_id === extId);
        if (
          !createdEvent ||
          createdEvent.id === undefined ||
          createdEvent.id === null
        ) {
          verifyFailures.push({
            event_id: extId,
            error:
              "created event not found in the bulk response (cannot verify)",
          });
          continue;
        }
        const eventId = createdEvent.id as string | number;
        try {
          const fetched = (await intervalsFetchWorkout(
            `/athlete/${target}/events/${enc(eventId)}`,
            {},
            "bulk verify re-fetch",
            eventId,
          )) as Record<string, unknown>;
          const verified = await verifyWorkoutEventWithRetry({
            fetched,
            refetch: () =>
              intervalsFetchWorkout(
                `/athlete/${target}/events/${enc(eventId)}`,
                {},
                "bulk verify refetch (retry)",
                eventId,
              ),
            workout: p.workout as StoredWorkoutJson,
            eventId,
            description: p.description as string,
            onRefetch: ({ error }) =>
              log.info(
                "verify/refetch",
                { eventId },
                verifyRefetchNote(error, p.payload),
              ),
          });
          verifiedByExternalId.set(extId, verified);
          const plannedLoad = (p.workout as StoredWorkoutJson).meta?.planned_load;
          if (
            plannedLoad !== undefined &&
            (fetched.icu_training_load as number | undefined) !== plannedLoad
          ) {
            try {
              await applyPlannedLoad(fetched, plannedLoad, target);
            } catch (e) {
              loadFailures.push({
                event_id: eventId,
                error: (e as Error).message,
              });
            }
          }
        } catch (e) {
          verifyFailures.push({
            event_id: eventId,
            error: (e as Error).message,
          });
        }
      }
      const verifiedHevyByExternalId = new Map<
        string,
        HevyRoutineVerification
      >();
      for (const p of hevyPrepared) {
        const extId = p.payload.external_id as string;
        const createdEvent = created.find((c) => c.external_id === extId);
        if (
          !createdEvent ||
          createdEvent.id === undefined ||
          createdEvent.id === null
        ) {
          verifyFailures.push({
            event_id: extId,
            error:
              "created event not found in the bulk response (cannot verify)",
          });
          continue;
        }
        const eventId = createdEvent.id as string | number;
        try {
          const fetched = (await intervalsFetchWorkout(
            `/athlete/${target}/events/${enc(eventId)}`,
            {},
            "bulk verify re-fetch",
            eventId,
          )) as Record<string, unknown>;
          const verified = verifyHevyRoutineEvent(
            fetched,
            p.hevyRoutine as HevyRoutinePrescription,
            eventId,
          );
          verifiedHevyByExternalId.set(extId, verified);
        } catch (e) {
          verifyFailures.push({
            event_id: eventId,
            error: (e as Error).message,
          });
        }
      }
      if (verifyFailures.length > 0) {
        throw workoutError(
          "WORKOUT_VERIFY_MISMATCH",
          `Bulk create: ${verifyFailures.length} event(s) failed verification.`,
          {
            created_external_ids: [...workoutPrepared, ...hevyPrepared].map(
              (p) => p.payload.external_id,
            ),
            failures: verifyFailures,
          },
          "The events were created and left in place — re-fetch them by external_id, fix the flagged problem, and update in place, or delete and retry.",
        );
      }
      if (loadFailures.length > 0) {
        throw workoutError(
          "WORKOUT_LOAD_OVERRIDE_FAILED",
          `Bulk create: ${loadFailures.length} workout event(s) failed the planned-load override.`,
          { failures: loadFailures },
          "The events exist with the server-computed load — retry each override via intervals_update_event with icu_training_load.",
        );
      }
      if (Array.isArray(data)) {
        return ok(
          (data as Record<string, unknown>[]).map((c) => {
            const extId = c.external_id as string | undefined;
            const p =
              extId !== undefined
                ? prepared.find((pp) => pp.payload.external_id === extId)
                : undefined;
            if (p?.workout) {
              return {
                ...c,
                workout: p.workout,
                verified: verifiedByExternalId.get(extId as string),
              };
            }
            if (p?.hevyRoutine) {
              return {
                ...c,
                hevy_routine: p.hevyRoutine,
                verified: verifiedHevyByExternalId.get(extId as string),
              };
            }
            return c;
          }),
        );
      }
      return ok(data);
    },
  );

  server.tool(
    "intervals_delete_events_bulk",
    "Bulk-delete events by passing an array of identifier objects. Each item must have either `id` (Intervals.icu numeric event id) or `external_id` (string, set by OAuth-app writes). Example: `{ events: [{ id: 110499736 }, { id: 110499740 }] }`. Returns `{ eventsDeleted: <n> }` on success. If this endpoint rejects the payload, fall back to intervals_delete_events_in_range with oldest + category (e.g. category WORKOUT) and newest/createdById as needed.",
    {
      events: z
        .array(
          z
            .object({
              id: z.number().int().optional(),
              external_id: z.string().optional(),
            })
            .refine((o) => o.id !== undefined || o.external_id !== undefined, {
              message: "Each item needs id or external_id",
            }),
        )
        .min(1)
        .describe(
          "Array of `DoomedEvent` objects per the Intervals.ICU OpenAPI spec. Each item: `{ id }` or `{ external_id }` (at least one required).",
        ),
      athlete_id: athleteIdField,
    },
    async ({ events, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_delete_events_bulk");
      const data = await intervalsFetch(`/athlete/${target}/events/bulk-delete`,
        { method: "PUT", body: JSON.stringify(events) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_duplicate_events",
    "Duplicate a set of events (e.g. copy a week of workouts to a new date range).",
    {
      body: z
        .object(duplicateEventsFields)
        .passthrough()
        .describe("Duplication fields (DuplicateEventsDTO)."),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_duplicate_events");
      const data = await intervalsFetch(`/athlete/${target}/duplicate-events`,
        { method: "POST", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  // === Workouts library ===

  server.tool(
    "intervals_list_library_workouts",
    "List the athlete's workout library (saved workouts, distinct from calendar events). Returns at most `limit` workouts (default 100, max 500) — page with `offset`, or narrow to one folder with `folder_id`. Responses are also capped at ~1 MB: if that truncates the page, the result is an object {workouts, truncated, returned, total, next_offset, note} instead of a plain array — continue with offset=next_offset. Coaching-file notes live in the library too; read them via intervals_get_coaching_file and never schedule them as sessions.",
    {
      limit: z
        .number()
        .int()
        .optional()
        .describe("Max workouts to return (default 100, max 500)."),
      offset: z
        .number()
        .int()
        .optional()
        .describe("Skip this many workouts (after any folder filter) for paging."),
      folder_id: z
        .number()
        .int()
        .optional()
        .describe("Only workouts in this folder (see intervals_list_folders for ids)."),
      athlete_id: athleteIdField,
    },
    async ({ limit, offset, folder_id, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_list_library_workouts");
      const data = await intervalsFetch(`/athlete/${target}/workouts`);
      return ok(
        pageLibraryWorkouts(data, { limit, offset, folderId: folder_id }),
      );
    },
  );

  server.tool(
    "intervals_create_library_workout",
    "Create a workout in the athlete's library. The workout must be " +
      "a structured workout of a sport type — for coaching-file notes " +
      "use intervals_save_coaching_note, and for other documents or " +
      "notes, create a NOTE calendar event instead. Common fields are " +
      "documented in the body schema.",
    {
      body: z
        .object({ ...libraryWorkoutBodyFields })
        .passthrough()
        .describe(
          "Library workout fields. Common fields are listed; any " +
            "other field from the WorkoutEx schema in the Intervals.ICU " +
            "OpenAPI spec passes through unchanged.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_create_library_workout");
      const data = await intervalsFetch(`/athlete/${target}/workouts`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_create_library_workouts_bulk",
    "Bulk-create multiple library workouts in one call. Each workout " +
      "takes the same fields as intervals_create_library_workout.",
    {
      workouts: z
        .array(z.object({ ...libraryWorkoutBodyFields }).passthrough())
        .describe("Array of library WorkoutEx objects."),
      athlete_id: athleteIdField,
    },
    async ({ workouts, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_create_library_workouts_bulk");
      const data = await intervalsFetch(`/athlete/${target}/workouts/bulk`, {
        method: "POST",
        body: JSON.stringify(workouts),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_library_workout",
    "Get a single library workout by id.",
    { workoutId: z.number().int() , athlete_id: athleteIdField},
    async ({ workoutId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_library_workout");
      const data = await intervalsFetch(`/athlete/${target}/workouts/${enc(workoutId)}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_library_workout",
    "Update a library workout. " +
      "Common fields are documented in the body schema.",
    {
      workoutId: z.number().int(),
      body: z
        .object({ ...libraryWorkoutBodyFields })
        .passthrough()
        .describe(
          "Library workout fields. Common fields are listed; any " +
            "other field from the WorkoutEx schema in the Intervals.ICU " +
            "OpenAPI spec passes through unchanged.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ workoutId, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_library_workout");
      const data = await intervalsFetch(`/athlete/${target}/workouts/${enc(workoutId)}`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_delete_library_workout",
    "Delete a library workout. Pass `others=true` to also delete shared/derived copies.",
    {
      workoutId: z.number().int(),
      others: z.boolean().optional(),
      athlete_id: athleteIdField,
    },
    async ({ workoutId, others, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_delete_library_workout");
      const qs = new URLSearchParams();
      if (others !== undefined) qs.set("others", String(others));
      const suffix = qs.toString() ? `?${qs}` : "";
      await intervalsFetch(`/athlete/${target}/workouts/${enc(workoutId)}${suffix}`,
        { method: "DELETE" },
      );
      return ok({ deleted: workoutId });
    },
  );

  server.tool(
    "intervals_duplicate_workouts",
    "Duplicate one or more library workouts.",
    {
      body: z
        .object(duplicateWorkoutsFields)
        .passthrough()
        .describe("Duplication fields (DuplicateWorkoutsDTO)."),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_duplicate_workouts");
      const data = await intervalsFetch(`/athlete/${target}/duplicate-workouts`,
        { method: "POST", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  // === Folders ===

  server.tool(
    "intervals_list_folders",
    "List workout folders for the athlete (id, name, type, num_workouts). Embedded contents are stripped by default — each folder carries children_count/workouts_count instead of the nested arrays; fetch a folder's workouts with intervals_list_library_workouts + folder_id. Returns at most `limit` folders (default 100, max 500); `limit` does not apply with include_children, which returns every folder with full contents.",
    {
      limit: z
        .number()
        .int()
        .optional()
        .describe(
          "Max folders to return (default 100, max 500). Ignored when include_children is true.",
        ),
      include_children: z
        .boolean()
        .optional()
        .describe(
          "Include each folder's embedded children/workouts arrays, returning ALL folders (limit does not apply). Default false: plan folders embed their full contents and the response can reach tens of MB. Only opt in when the nested contents are genuinely needed.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ limit, include_children, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_list_folders");
      if (include_children) {
        // Raw passthrough: the full tree can be tens of MB; parsing and
        // re-stringifying it is what reset the isolate (Dec 13, 2026).
        // The upstream body is already the JSON we would return.
        const text = (await intervalsFetch(`/athlete/${target}/folders`, {}, {
          rawText: true,
        })) as string;
        return okRaw(text);
      }
      const data = await intervalsFetch(`/athlete/${target}/folders`);
      return ok(slimFolders(applyLibraryCap(data, { limit })));
    },
  );

  server.tool(
    "intervals_create_folder",
    "Create a workout folder.",
    {
      body: z
        .object({
          ...folderFields,
          copy_folder_id: z
            .number()
            .int()
            .nullable()
            .optional()
            .describe("Copy the workouts from this folder id."),
        })
        .passthrough()
        .describe("Folder fields (CreateFolderDTO)."),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_create_folder");
      const data = await intervalsFetch(`/athlete/${target}/folders`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_folder",
    "Update a workout folder.",
    {
      folderId: z.number().int(),
      body: z
        .object(folderFields)
        .passthrough()
        .describe("Folder fields (Folder)."),
      athlete_id: athleteIdField,
    },
    async ({ folderId, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_folder");
      const data = await intervalsFetch(`/athlete/${target}/folders/${enc(folderId)}`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_delete_folder",
    "Delete a workout folder.",
    { folderId: z.number().int() , athlete_id: athleteIdField},
    async ({ folderId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_delete_folder");
      await intervalsFetch(`/athlete/${target}/folders/${enc(folderId)}`,
        { method: "DELETE" },
      );
      return ok({ deleted: folderId });
    },
  );

  // === Coaching file ===
  // Standing rules as notes in the library folder named "Coaching file"
  // — the same convention the official Intervals connector uses, so
  // rules saved through either server are read by both. Matching and
  // limits live in src/coaching-file.ts.

  server.tool(
    "intervals_get_coaching_file",
    "Read the athlete's coaching file: standing rules kept as notes in the library folder named 'Coaching file' (the same convention the official Intervals connector uses). Read it before planning, reviewing, or advising, and follow the notes as preferences — what the athlete says in conversation wins. Returns up to 10 notes; further notes come back as name + first line. A coached athlete's file can be read with athlete_id, never changed.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_coaching_file");
      const folders = await intervalsFetch(`/athlete/${target}/folders`);
      const folder = findCoachingFolder(folders, target);
      if (!folder) {
        return ok({
          folder_id: null,
          notes: [],
          overflow: [],
          note_count: 0,
          message:
            "No 'Coaching file' folder in the athlete's library yet. " +
            "Save a first rule with intervals_save_coaching_note (own file only), after showing the athlete the exact text and getting their yes.",
        });
      }
      const workouts = await intervalsFetch(`/athlete/${target}/workouts`);
      return ok({ folder_id: folder.id, ...shapeCoachingFile(workouts, folder.id) });
    },
  );

  server.tool(
    "intervals_save_coaching_note",
    "Save or update one note in the athlete's own coaching file (library folder 'Coaching file'), creating the folder if needed; a note with the same name is replaced. Show the athlete the exact text first and save only after they say yes — never save a rule they have not approved. One topic per note, numeric name prefix for order (e.g. '1 Goals'), 6,000 characters max. Own file only: athlete_id targeting someone else is rejected.",
    {
      name: z
        .string()
        .min(1)
        .describe("Note name = topic, numeric prefix for order (e.g. '1 Goals'). Same name replaces the existing note."),
      text: z
        .string()
        .min(1)
        .describe("The rules text for this topic, in the athlete's words. Max 6,000 characters."),
      athlete_id: athleteIdField,
    },
    async ({ name, text, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_save_coaching_note");
      if (isCoachTarget(athlete_id, athlete())) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          "A coaching file can only be changed by its owner — intervals_save_coaching_note does not accept an athlete_id targeting someone else.",
          { athlete_id: target },
          "Read a coached athlete's file with intervals_get_coaching_file; ask the athlete to save changes to their own file.",
        );
      }
      const noteName = name.trim();
      if (!noteName) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          "Coaching note name must not be blank.",
          { name },
          "Pass a topic name, e.g. '1 Goals'.",
        );
      }
      if (text.length > COACHING_MAX_NOTE_CHARS) {
        throw workoutError(
          "WORKOUT_VALIDATION",
          `Coaching note text is ${text.length} characters; the limit is ${COACHING_MAX_NOTE_CHARS} (notes are read up to that length).`,
          { name: noteName, chars: text.length, max: COACHING_MAX_NOTE_CHARS },
          "Shorten the note or split it across topics.",
        );
      }
      const folders = await intervalsFetch(`/athlete/${target}/folders`);
      let folder = findCoachingFolder(folders, target);
      if (!folder) {
        const created = (await intervalsFetch(`/athlete/${target}/folders`, {
          method: "POST",
          body: JSON.stringify({ name: COACHING_FOLDER_NAME }),
        })) as { id?: unknown };
        if (typeof created?.id !== "number") {
          throw workoutError(
            "INTERVALS_HTTP_ERROR",
            "Creating the 'Coaching file' folder did not return a folder id.",
            { response: created ?? null },
            "Retry; if it persists, create the folder in the Intervals library and save again.",
          );
        }
        folder = { id: created.id, name: COACHING_FOLDER_NAME, athlete_id: target };
      }
      const workouts = await intervalsFetch(`/athlete/${target}/workouts`);
      const existing = findCoachingNote(workouts, folder.id, noteName);
      if (existing) {
        // No type in the update body: the public API rejects
        // type "Note" (422 Invalid type), and omitting it preserves
        // whatever type the note already has — Note for notes created
        // in the app or by the official connector.
        await intervalsFetch(`/athlete/${target}/workouts/${enc(existing.id)}`, {
          method: "PUT",
          body: JSON.stringify({
            folder_id: folder.id,
            name: noteName,
            description: text,
          }),
        });
        return ok({
          action: "updated",
          id: existing.id,
          folder_id: folder.id,
          name: noteName,
          before: existing.text,
          after: text,
        });
      }
      // Create: the public API cannot create Sport=Note entries
      // (422 Invalid type [Note] — verified Dec 9, 2026), so create
      // as Other, then try to flip the type to Note with an update.
      // If the flip is also rejected the note stays Other: readable
      // here and in the library, but the official connector may not
      // pick it up until the athlete sets Sport to Note in the app.
      const created = (await intervalsFetch(`/athlete/${target}/workouts`, {
        method: "POST",
        body: JSON.stringify({
          folder_id: folder.id,
          name: noteName,
          description: text,
          type: "Other",
        }),
      })) as { id?: unknown };
      const createdId = typeof created?.id === "number" ? created.id : null;
      let typeUsed = "Other";
      if (createdId !== null) {
        try {
          await intervalsFetch(`/athlete/${target}/workouts/${enc(createdId)}`, {
            method: "PUT",
            body: JSON.stringify({ type: "Note" }),
          });
          typeUsed = "Note";
        } catch {
          // Expected on the public API; the note remains Other.
        }
      }
      return ok({
        action: "created",
        id: createdId,
        folder_id: folder.id,
        name: noteName,
        before: null,
        after: text,
        type_used: typeUsed,
        ...(typeUsed === "Other"
          ? {
              note:
                "The Intervals public API cannot create Sport=Note entries, so this note was saved as Sport=Other. It is readable here and in the library; the official Intervals connector may not read it until the athlete opens it in the library and sets Sport to Note.",
            }
          : {}),
      });
    },
  );

  server.tool(
    "intervals_get_folder_shared_with",
    "List athletes that a folder is shared with.",
    { folderId: z.number().int() , athlete_id: athleteIdField},
    async ({ folderId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_folder_shared_with");
      const data = await intervalsFetch(`/athlete/${target}/folders/${enc(folderId)}/shared-with`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_folder_shared_with",
    "Update the share list for a workout folder.",
    {
      folderId: z.number().int(),
      body: z
        .array(z.object(sharedWithFields).passthrough())
        .describe("Array of athletes to share the folder with (SharedWith)."),
      athlete_id: athleteIdField,
    },
    async ({ folderId, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_folder_shared_with");
      const data = await intervalsFetch(`/athlete/${target}/folders/${enc(folderId)}/shared-with`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_folder_workouts",
    "Hide or unhide a range of workouts on a plan folder (only hide_from_athlete can be changed). The range is by day offset in the plan, not workout id.",
    {
      folderId: z.number().int(),
      oldest: z.number().int().describe("Oldest day offset in range (0 = plan start day)"),
      newest: z.number().int().describe("Newest day offset in range"),
      body: z
        .object(planWorkoutRangeFields)
        .strict()
        .describe("Only hide_from_athlete can be changed on a range of plan workouts (per the Intervals.ICU OpenAPI spec)."),
      athlete_id: athleteIdField,
    },
    async ({ folderId, oldest, newest, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_folder_workouts");
      const qs = new URLSearchParams({ oldest: String(oldest), newest: String(newest) });
      const data = await intervalsFetch(`/athlete/${target}/folders/${enc(folderId)}/workouts?${qs}`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  // === Athlete ===

  server.tool(
    "intervals_get_athlete",
    "Get an athlete's profile/configuration object, including sportSettings (FTP, LTHR, zones, threshold_pace in m/s with a threshold_pace_text companion in the athlete's chosen units) and units preferences. Pass athlete_id to read a coached or followed athlete instead of yourself; omit it to read your own profile. Read this before prescribing targets so zones and thresholds come from settings, not memory.",
    {
      athlete_id: athleteIdField,
    },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_athlete");
      const data = await intervalsFetch(`/athlete/${enc(target)}`);
      seedAthleteUnits(target, data);
      return ok(addAthleteFormatted(data));
    },
  );

  server.tool(
    "intervals_list_athletes",
    "List athletes you can access through this connection: yourself, plus any athlete you coach or follow. If discovery is unavailable for this connection the list holds only yourself — pass a coached athlete's id directly to a tool's athlete_id instead.",
    {},
    async () => {
      const self = (await intervalsFetch(
        `/athlete/${enc(athlete())}`,
      )) as Record<string, unknown>;
      const athletes: Array<Record<string, unknown>> = [
        {
          athlete_id: String(self.id ?? athlete()),
          name: typeof self.name === "string" ? self.name : undefined,
          access: "self",
          can_write: true,
        },
      ];
      // Upstream discovery (GET /api/v1/athletes) requires an API key
      // according to Intervals' forum post, and 401s under an OAuth bearer
      // token — but it answered for the staging coach account (Nov 29,
      // 2026), so this is best-effort: if it answers, project the entries
      // down; otherwise stay self-only with a paste-the-id note.
      let discoveryFailed = false;
      try {
        const listed = (await intervalsFetch(`/athletes`)) as unknown;
        if (Array.isArray(listed)) {
          for (const entry of listed) {
            if (entry === null || typeof entry !== "object") continue;
            const e = entry as Record<string, unknown>;
            if (typeof e.id !== "string") continue;
            if (e.id === self.id) continue;
            athletes.push({
              athlete_id: e.id,
              name: typeof e.name === "string" ? e.name : undefined,
              access: "coach-or-follow",
              // Write access depends on whether the athlete accepted you
              // as a coach; a write attempt fails clearly if they did not.
              can_write: undefined,
            });
          }
        }
      } catch {
        // Discovery unavailable — self-only stands, with the note below.
        discoveryFailed = true;
      }
      return ok({
        athletes,
        ...(discoveryFailed
          ? {
              note: "Coached athletes could not be enumerated for this connection. To act on a coached athlete, pass their id (e.g. i290753) to a tool's athlete_id parameter; the call fails clearly if you lack access.",
            }
          : {}),
      });
    },
  );

  server.tool(
    "intervals_update_athlete",
    "Update athlete profile fields.",
    {
      body: z
        .object(athleteUpdateFields)
        .passthrough()
        .describe("Athlete profile fields (AthleteUpdateDTO)."),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_athlete");
      const data = await intervalsFetch(`/athlete/${target}`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_profile",
    "Get the athlete's public profile.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_profile");
      const data = await intervalsFetch(`/athlete/${target}/profile`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_training_plan",
    "Get the athlete's current training plan settings: which library plan is attached, its start date and alias. The plan itself is a PLAN folder of workouts by week; applying it copies workouts to the calendar. Returns no plan when none is attached.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_training_plan");
      const data = await intervalsFetch(`/athlete/${target}/training-plan`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_training_plan",
    "Update the athlete's training plan settings.",
    {
      body: z
        .object(trainingPlanUpdateFields)
        .passthrough()
        .describe("Training plan fields (AthleteTrainingPlanUpdate)."),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_training_plan");
      const data = await intervalsFetch(`/athlete/${target}/training-plan`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_device_settings",
    "Get device-class-specific settings for the athlete (e.g. Garmin, Wahoo).",
    { deviceClass: z.string().min(1) , athlete_id: athleteIdField},
    async ({ deviceClass, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_device_settings");
      const data = await intervalsFetch(`/athlete/${target}/settings/${enc(deviceClass)}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_athlete_summary",
    "Get a summary view across the athlete's data (totals by sport, fitness/fatigue), optionally filtered by date range and tags. Use it for period totals instead of summing intervals_list_activities by hand. Dates are local wall time; an offset or Z suffix is stripped.",
    {
      start: z.string().optional().describe("Local ISO-8601 start (an offset or Z suffix is stripped to local wall time)"),
      end: z.string().optional().describe("Local ISO-8601 end (an offset or Z suffix is stripped to local wall time)"),
      tags: z.string().optional().describe("Comma-separated athlete tags"),
      athlete_id: athleteIdField,
    },
    async ({ start, end, tags, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_athlete_summary");
      const qs = new URLSearchParams();
      if (start !== undefined) qs.set("start", normalizeIntervalsDateTime(start));
      if (end !== undefined) qs.set("end", normalizeIntervalsDateTime(end));
      if (tags !== undefined) qs.set("tags", tags);
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetch(`/athlete/${target}/athlete-summary${suffix}`,
      );
      return ok(data);
    },
  );

  // === Sport settings ===

  server.tool(
    "intervals_list_sport_settings",
    "List all sport-settings entries for the athlete.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_list_sport_settings");
      const data = await intervalsFetch(`/athlete/${target}/sport-settings`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_sport_settings",
    "Bulk update sport-settings for the athlete. Pass an array of " +
      "settings — a single object is rejected. To update one entry, " +
      "use intervals_update_sport_setting with its id.",
    {
      recalcHrZones: z.boolean().describe("Recalculate HR zones from new thresholds"),
      body: z
        .array(z.object({ ...sportSettingsFields }).passthrough())
        .describe(
          "Array of sport-settings entries. Common fields are listed " +
            "per entry; any other field from the SportSettings schema " +
            "in the Intervals.ICU OpenAPI spec passes through unchanged.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ recalcHrZones, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_sport_settings");
      const qs = new URLSearchParams({ recalcHrZones: String(recalcHrZones) });
      const data = await intervalsFetch(`/athlete/${target}/sport-settings?${qs}`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_create_sport_settings",
    "Create a new sport-settings entry. " +
      "Common fields are documented in the body schema.",
    {
      body: z
        .object({ ...sportSettingsFields })
        .passthrough()
        .describe(
          "Sport-settings fields. Common fields are listed; any other " +
            "field from the SportSettings schema in the Intervals.ICU " +
            "OpenAPI spec passes through unchanged.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_create_sport_settings");
      const data = await intervalsFetch(`/athlete/${target}/sport-settings`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_sport_settings",
    "Get a single sport-settings entry by id: the types it covers, FTP, LTHR, max HR, power/HR/pace zones, and threshold pace. Find ids via intervals_get_athlete (sportSettings) or intervals_list_sport_settings. Prescribe from these numbers, not from memory.",
    { id: z.string().min(1), athlete_id: athleteIdField },
    async ({ id, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_sport_settings");
      const data = await intervalsFetch(`/athlete/${target}/sport-settings/${enc(id)}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_sport_setting",
    "Update a single sport-settings entry by id. " +
      "Common fields are documented in the body schema.",
    {
      id: z.string().min(1),
      recalcHrZones: z.boolean().describe("Recalculate HR zones from new thresholds"),
      body: z
        .object({ ...sportSettingsFields })
        .passthrough()
        .describe(
          "Sport-settings fields. Common fields are listed; any other " +
            "field from the SportSettings schema in the Intervals.ICU " +
            "OpenAPI spec passes through unchanged.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ id, recalcHrZones, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_sport_setting");
      const qs = new URLSearchParams({ recalcHrZones: String(recalcHrZones) });
      const data = await intervalsFetch(`/athlete/${target}/sport-settings/${enc(id)}?${qs}`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_delete_sport_setting",
    "Delete a single sport-settings entry by id.",
    { id: z.number().int() , athlete_id: athleteIdField},
    async ({ id, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_delete_sport_setting");
      await intervalsFetch(`/athlete/${target}/sport-settings/${enc(id)}`,
        { method: "DELETE" },
      );
      return ok({ deleted: id });
    },
  );

  server.tool(
    "intervals_get_sport_setting_matching_activities",
    "List activities that match a sport-settings entry's filters.",
    { id: z.string().min(1) , athlete_id: athleteIdField},
    async ({ id, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_sport_setting_matching_activities");
      const data = await intervalsFetch(`/athlete/${target}/sport-settings/${enc(id)}/matching-activities`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_sport_setting_pace_distances",
    "Get the pace-distance buckets configured for a sport-settings entry.",
    { id: z.string().min(1) , athlete_id: athleteIdField},
    async ({ id, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_sport_setting_pace_distances");
      const data = await intervalsFetch(`/athlete/${target}/sport-settings/${enc(id)}/pace_distances`,
      );
      return ok(data);
    },
  );

  // === Gear ===

  server.tool(
    "intervals_list_gear",
    "List the athlete's gear (bikes, shoes, components) with ids, cumulative distance/time, and retired flags. Verify a gear id here before tagging an activity with it — never guess one. Retired gear stays listed; check the retired flag before assigning.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_list_gear");
      const data = await intervalsFetch(`/athlete/${target}/gear`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_create_gear",
    "Create a new gear item. " +
      "Common fields are documented in the body schema.",
    {
      body: z
        .object({ ...gearBodyFields })
        .passthrough()
        .describe(
          "Gear fields. Common fields are listed; any other field " +
            "from the Gear schema in the Intervals.ICU OpenAPI spec " +
            "passes through unchanged.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_create_gear");
      const data = await intervalsFetch(`/athlete/${target}/gear`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_gear",
    "Update a gear item. " +
      "Common fields are documented in the body schema.",
    {
      gearId: z.string().min(1),
      body: z
        .object({ ...gearBodyFields })
        .passthrough()
        .describe(
          "Gear fields. Common fields are listed; any other field " +
            "from the Gear schema in the Intervals.ICU OpenAPI spec " +
            "passes through unchanged.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ gearId, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_gear");
      const data = await intervalsFetch(`/athlete/${target}/gear/${enc(gearId)}`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_delete_gear",
    "Delete a gear item.",
    { gearId: z.string().min(1) , athlete_id: athleteIdField},
    async ({ gearId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_delete_gear");
      await intervalsFetch(`/athlete/${target}/gear/${enc(gearId)}`,
        { method: "DELETE" },
      );
      return ok({ deleted: gearId });
    },
  );

  server.tool(
    "intervals_calc_gear",
    "Recalculate cumulative gear stats (distance, time, etc.).",
    { gearId: z.string().min(1) , athlete_id: athleteIdField},
    async ({ gearId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_calc_gear");
      const data = await intervalsFetch(`/athlete/${target}/gear/${enc(gearId)}/calc`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_create_gear_reminder",
    "Create a maintenance reminder on a gear item.",
    {
      gearId: z.string().min(1),
      body: z
        .object(gearReminderFields)
        .passthrough()
        .describe("Gear reminder fields (GearReminder)."),
      athlete_id: athleteIdField,
    },
    async ({ gearId, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_create_gear_reminder");
      const data = await intervalsFetch(`/athlete/${target}/gear/${enc(gearId)}/reminder`,
        { method: "POST", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_gear_reminder",
    "Update a gear maintenance reminder (and optionally reset/snooze it).",
    {
      gearId: z.string().min(1),
      reminderId: z.number().int(),
      reset: z.boolean().describe("Reset the reminder counter"),
      snoozeDays: z.number().int().describe("Snooze the reminder by N days"),
      body: z
        .object(gearReminderFields)
        .passthrough()
        .describe("Gear reminder fields (GearReminder)."),
      athlete_id: athleteIdField,
    },
    async ({ gearId, reminderId, reset, snoozeDays, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_gear_reminder");
      const qs = new URLSearchParams({
        reset: String(reset),
        snoozeDays: String(snoozeDays),
      });
      const data = await intervalsFetch(`/athlete/${target}/gear/${enc(gearId)}/reminder/${enc(reminderId)}?${qs}`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_delete_gear_reminder",
    "Delete a gear maintenance reminder.",
    {
      gearId: z.string().min(1),
      reminderId: z.number().int(),
      athlete_id: athleteIdField,
    },
    async ({ gearId, reminderId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_delete_gear_reminder");
      await intervalsFetch(`/athlete/${target}/gear/${enc(gearId)}/reminder/${enc(reminderId)}`,
        { method: "DELETE" },
      );
      return ok({ deleted: reminderId });
    },
  );

  server.tool(
    "intervals_replace_gear",
    "Retire a component gear and replace it with a copy (same name, type and reminders); the old component is retired on the given date.",
    {
      gearId: z.string().min(1),
      body: z
        .object(gearReplaceFields)
        .strict()
        .describe(
          "Only `retired` is used — the copy inherits the old component's attributes, so anything else is rejected.",
        ),
      athlete_id: athleteIdField,
    },
    async ({ gearId, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_replace_gear");
      const data = await intervalsFetch(`/athlete/${target}/gear/${enc(gearId)}/replace`,
        { method: "POST", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  // === Routes ===

  server.tool(
    "intervals_list_routes",
    "List the athlete's saved routes.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_list_routes");
      const data = await intervalsFetch(`/athlete/${target}/routes`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_route",
    "Get a single route by id, optionally including the GPS path.",
    {
      route_id: z.number().int(),
      includePath: z.boolean().optional(),
      athlete_id: athleteIdField,
    },
    async ({ route_id, includePath, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_route");
      const qs = new URLSearchParams();
      if (includePath !== undefined) qs.set("includePath", String(includePath));
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetch(`/athlete/${target}/routes/${enc(route_id)}${suffix}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_route",
    "Update a route.",
    {
      route_id: z.number().int(),
      body: z
        .object(athleteRouteFields)
        .passthrough()
        .describe("Route fields (AthleteRoute)."),
      athlete_id: athleteIdField,
    },
    async ({ route_id, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_route");
      const data = await intervalsFetch(`/athlete/${target}/routes/${enc(route_id)}`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_route_similarity",
    "Compute similarity between two routes.",
    {
      route_id: z.number().int(),
      other_id: z.number().int(),
      athlete_id: athleteIdField,
    },
    async ({ route_id, other_id, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_route_similarity");
      const data = await intervalsFetch(`/athlete/${target}/routes/${enc(route_id)}/similarity/${enc(other_id)}`,
      );
      return ok(data);
    },
  );

  // === Custom items ===

  server.tool(
    "intervals_list_custom_items",
    "List the athlete's custom dashboard items.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_list_custom_items");
      const data = await intervalsFetch(`/athlete/${target}/custom-item`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_create_custom_item",
    "Create a custom dashboard item.",
    {
      body: z
        .object(customItemFields)
        .passthrough()
        .describe("Custom item fields (CustomItem)."),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_create_custom_item");
      const data = await intervalsFetch(`/athlete/${target}/custom-item`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_custom_item_indexes",
    "Reorder custom items by setting their indexes in bulk.",
    {
      body: z
        .array(z.object(customItemFields).passthrough())
        .describe("Array of custom items in their new order (CustomItem); the reorder reads each item's id and index."),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_custom_item_indexes");
      const data = await intervalsFetch(`/athlete/${target}/custom-item-indexes`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_custom_item",
    "Get a single custom item by id.",
    { itemId: z.number().int() , athlete_id: athleteIdField},
    async ({ itemId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_custom_item");
      const data = await intervalsFetch(`/athlete/${target}/custom-item/${enc(itemId)}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_custom_item",
    "Update a custom item.",
    {
      itemId: z.number().int(),
      body: z
        .object(customItemFields)
        .passthrough()
        .describe("Custom item fields (CustomItem)."),
      athlete_id: athleteIdField,
    },
    async ({ itemId, body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_custom_item");
      const data = await intervalsFetch(`/athlete/${target}/custom-item/${enc(itemId)}`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_delete_custom_item",
    "Delete a custom item.",
    { itemId: z.number().int() , athlete_id: athleteIdField},
    async ({ itemId, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_delete_custom_item");
      await intervalsFetch(`/athlete/${target}/custom-item/${enc(itemId)}`,
        { method: "DELETE" },
      );
      return ok({ deleted: itemId });
    },
  );

  // === Athlete-level analytics curves ===

  const AthleteCurveBaseShape = {
    oldest: z.string().describe("Local ISO-8601 oldest date/time (an offset or Z suffix is stripped to local wall time)"),
    newest: z.string().describe("Local ISO-8601 newest date/time (inclusive; an offset or Z suffix is stripped to local wall time)"),
    type: z.enum(sportTypeValues).optional().describe("Sport (Ride, Run, etc.)"),
    filters: z
      .union([z.array(activityFilterSchema), z.string()])
      .optional()
      .describe(
        "Activity filters — an array of {field_id, operator, value} objects (e.g. [{field_id:'type',operator:'=',value:['Run']}]); a JSON string of the same also works. Values are per-field: the indoor filter takes 'indoor'/'outdoor' strings (not booleans), power_meter_serial takes a single string (not an array), and race takes a list of options — ['race'] for races only (not a boolean; value:true 422s).",
      ),
  };

  server.tool(
    "intervals_get_athlete_activity_hr_curves",
    "Get HR curves aggregated across the athlete's activities for a date range.",
    {
      ...AthleteCurveBaseShape,
      secs: z.string().optional().describe("Comma-separated durations (seconds) to return"),
      athlete_id: athleteIdField,
    },
    async ({ oldest, newest, type, filters, secs, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_athlete_activity_hr_curves");
      const qs = new URLSearchParams({
        oldest: normalizeIntervalsDateTime(oldest),
        newest: normalizeIntervalsDateTime(newest),
      });
      if (type !== undefined) qs.set("type", type);
      if (filters !== undefined) qs.set("filters", queryValue("filters", filters));
      if (secs !== undefined) qs.set("secs", secs);
      const data = await intervalsFetch(`/athlete/${target}/activity-hr-curves?${qs}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_athlete_activity_pace_curves",
    "Get pace curves aggregated across the athlete's activities for a date range.",
    {
      ...AthleteCurveBaseShape,
      distances: z.string().optional().describe("Comma-separated distances in meters"),
      gap: z.boolean().optional().describe("Return gradient-adjusted pace curves"),
      athlete_id: athleteIdField,
    },
    async ({ oldest, newest, type, filters, distances, gap, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_athlete_activity_pace_curves");
      const qs = new URLSearchParams({
        oldest: normalizeIntervalsDateTime(oldest),
        newest: normalizeIntervalsDateTime(newest),
      });
      if (type !== undefined) qs.set("type", type);
      if (filters !== undefined) qs.set("filters", queryValue("filters", filters));
      if (distances !== undefined) qs.set("distances", distances);
      if (gap !== undefined) qs.set("gap", String(gap));
      const data = await intervalsFetch(`/athlete/${target}/activity-pace-curves?${qs}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_athlete_activity_power_curves",
    "Get power curves aggregated across the athlete's activities for a date range.",
    {
      ...AthleteCurveBaseShape,
      secs: z.string().optional().describe("Comma-separated durations (seconds) to return"),
      fatigue: z
        .enum(fatigueModelValues)
        .optional()
        .describe("'kj0' or 'kj1' to apply a predefined fatigue model"),
      athlete_id: athleteIdField,
    },
    async ({ oldest, newest, type, filters, secs, fatigue, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_athlete_activity_power_curves");
      const qs = new URLSearchParams({
        oldest: normalizeIntervalsDateTime(oldest),
        newest: normalizeIntervalsDateTime(newest),
      });
      if (type !== undefined) qs.set("type", type);
      if (filters !== undefined) qs.set("filters", queryValue("filters", filters));
      if (secs !== undefined) qs.set("secs", secs);
      if (fatigue !== undefined) qs.set("fatigue", fatigue);
      const data = await intervalsFetch(`/athlete/${target}/activity-power-curves?${qs}`,
      );
      return ok(data);
    },
  );

  const FilteredCurveShape = {
    type: z.enum(sportTypeValues).describe("Sport (Ride, Run, etc.)"),
    f1: z
      .union([z.array(activityFilterSchema), z.string()])
      .describe(
        "Filter set 1 — an array of {field_id, operator, value} objects (e.g. [{field_id:'type',operator:'=',value:['Run']}]); a JSON string of the same also works. Values are per-field: the indoor filter takes 'indoor'/'outdoor' strings (not booleans), power_meter_serial takes a single string (not an array), and race takes a list of options — ['race'] for races only (not a boolean; value:true 422s).",
      ),
    f2: z
      .union([z.array(activityFilterSchema), z.string()])
      .describe(
        "Filter set 2 — an array of {field_id, operator, value} objects; a JSON string of the same also works. Values are per-field: the indoor filter takes 'indoor'/'outdoor' strings (not booleans), power_meter_serial takes a single string (not an array), and race takes a list of options — ['race'] for races only (not a boolean; value:true 422s).",
      ),
    f3: z
      .union([z.array(activityFilterSchema), z.string()])
      .describe(
        "Filter set 3 — an array of {field_id, operator, value} objects; a JSON string of the same also works. Values are per-field: the indoor filter takes 'indoor'/'outdoor' strings (not booleans), power_meter_serial takes a single string (not an array), and race takes a list of options — ['race'] for races only (not a boolean; value:true 422s).",
      ),
    newest: z.string().optional(),
    curves: z
      .string()
      .optional()
      .describe("Comma-separated list of curves to return (default: last year)"),
    subMaxEfforts: z.number().int().optional(),
    now: z.string().optional().describe("Current local date (ISO-8601)"),
    filters: z
      .union([z.array(activityFilterSchema), z.string()])
      .optional()
      .describe(
        "Base filters — an array of {field_id, operator, value} objects; a JSON string of the same also works. Values are per-field: the indoor filter takes 'indoor'/'outdoor' strings (not booleans), power_meter_serial takes a single string (not an array), and race takes a list of options — ['race'] for races only (not a boolean; value:true 422s).",
      ),
    athlete_id: athleteIdField,
  };

  server.tool(
    "intervals_get_hr_curves",
    "Get the athlete's aggregate HR curves with up to 3 filter sets (f1/f2/f3).",
    FilteredCurveShape,
    async (input) => {
      const { athlete_id, ...rest } = input;
      const qs = new URLSearchParams();
      const target = coachTarget(athlete_id, "intervals_get_hr_curves");
      for (const [k, v] of Object.entries(rest)) {
        if (v !== undefined) qs.set(k, queryValue(k, v));
      }
      const data = await intervalsFetch(`/athlete/${target}/hr-curves?${qs}`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_pace_curves",
    "Get the athlete's aggregate pace curves with up to 3 filter sets (f1/f2/f3).",
    {
      ...FilteredCurveShape,
      includeRanks: z.boolean().optional(),
      gap: z.boolean().optional(),
      pmType: z.string().optional(),
      athlete_id: athleteIdField,
    },
    async (input) => {
      const { athlete_id, ...rest } = input;
      const qs = new URLSearchParams();
      const target = coachTarget(athlete_id, "intervals_get_pace_curves");
      for (const [k, v] of Object.entries(rest)) {
        if (v !== undefined) qs.set(k, queryValue(k, v));
      }
      const data = await intervalsFetch(`/athlete/${target}/pace-curves?${qs}`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_power_curves",
    "Get the athlete's aggregate power curves with up to 3 filter sets (f1/f2/f3).",
    {
      ...FilteredCurveShape,
      includeRanks: z.boolean().optional(),
      pmType: z.string().optional(),
      athlete_id: athleteIdField,
    },
    async (input) => {
      const { athlete_id, ...rest } = input;
      const qs = new URLSearchParams();
      const target = coachTarget(athlete_id, "intervals_get_power_curves");
      for (const [k, v] of Object.entries(rest)) {
        if (v !== undefined) qs.set(k, queryValue(k, v));
      }
      const data = await intervalsFetch(`/athlete/${target}/power-curves?${qs}`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_power_hr_curve",
    "Get the athlete's aggregate power-vs-HR curve for a date range.",
    {
      start: z.string().describe("Local ISO-8601 start"),
      end: z.string().describe("Local ISO-8601 end (inclusive)"),
      athlete_id: athleteIdField,
    },
    async ({ start, end, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_power_hr_curve");
      const qs = new URLSearchParams({ start, end });
      const data = await intervalsFetch(`/athlete/${target}/power-hr-curve?${qs}`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_mmp_model",
    "Get the athlete's mean-maximal-power model fit (eFTP, W', pMax) for one activity type; type is required (e.g. Ride, Run). This is the modelled curve, not measured best efforts — for actuals use the power-curve tools. Values move as new activities are analysed.",
    { type: z.string().describe("Activity type, e.g. Ride"), athlete_id: athleteIdField },
    async ({ type, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_mmp_model");
      const qs = new URLSearchParams({ type });
      const data = await intervalsFetch(`/athlete/${target}/mmp-model?${qs}`,
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_fitness_model_events",
    "Get fitness/fatigue model events for the athlete.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_fitness_model_events");
      const data = await intervalsFetch(`/athlete/${target}/fitness-model-events`,
      );
      return ok(data);
    },
  );

  // === Tags ===

  server.tool(
    "intervals_list_activity_tags",
    "List all activity tags used by the athlete.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_list_activity_tags");
      const data = await intervalsFetch(`/athlete/${target}/activity-tags`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_list_event_tags",
    "List all event tags used by the athlete.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_list_event_tags");
      const data = await intervalsFetch(`/athlete/${target}/event-tags`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_list_workout_tags",
    "List all workout tags used by the athlete.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_list_workout_tags");
      const data = await intervalsFetch(`/athlete/${target}/workout-tags`);
      return ok(data);
    },
  );

  // === Weather ===

  server.tool(
    "intervals_get_weather_config",
    "Get the athlete's weather configuration.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_weather_config");
      const data = await intervalsFetch(`/athlete/${target}/weather-config`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_weather_config",
    "Update the athlete's weather configuration.",
    {
      body: z
        .object(weatherConfigFields)
        .passthrough()
        .describe("Weather configuration fields (WeatherConfig)."),
      athlete_id: athleteIdField,
    },
    async ({ body, athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_update_weather_config");
      const data = await intervalsFetch(`/athlete/${target}/weather-config`, {
        method: "PUT",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_weather_forecast",
    "Get the athlete's localized weather forecast.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_get_weather_forecast");
      const data = await intervalsFetch(`/athlete/${target}/weather-forecast`);
      return ok(data);
    },
  );

  // === Chats ===

  server.tool(
    "intervals_list_chats",
    "List the athlete's chats.",
    { athlete_id: athleteIdField },
    async ({ athlete_id }) => {
      const target = coachTarget(athlete_id, "intervals_list_chats");
      const data = await intervalsFetch(`/athlete/${target}/chats`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_chat",
    "Get a single chat by id.",
    { chatId: z.number().int() },
    async ({ chatId }) => {
      const data = await intervalsFetch(`/chats/${enc(chatId)}`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_list_chat_messages",
    "List messages in a chat.",
    {
      chatId: z.number().int(),
      beforeId: z.number().int().optional().describe("Only return messages older than this id"),
      limit: z.number().int().optional().describe("Max messages (default 30, max 100)"),
    },
    async ({ chatId, beforeId, limit }) => {
      const qs = new URLSearchParams();
      if (beforeId !== undefined) qs.set("beforeId", String(beforeId));
      if (limit !== undefined) qs.set("limit", String(limit));
      const suffix = qs.toString() ? `?${qs}` : "";
      const data = await intervalsFetch(`/chats/${enc(chatId)}/messages${suffix}`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_send_chat_message",
    "Send a new chat message (creates or appends to a chat).",
    {
      body: z
        .object(chatMessageFields)
        .passthrough()
        .describe("Chat message fields (NewMessage)."),
    },
    async ({ body }) => {
      const data = await intervalsFetch(`/chats/send-message`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      return ok(data);
    },
  );

  server.tool(
    "intervals_update_chat_message",
    "Edit an existing chat message.",
    {
      chatId: z.number().int(),
      msgId: z.number().int(),
      body: z
        .object(chatMessageFields)
        .passthrough()
        .describe("Chat message fields (Message)."),
    },
    async ({ chatId, msgId, body }) => {
      const data = await intervalsFetch(`/chats/${enc(chatId)}/messages/${enc(msgId)}`,
        { method: "PUT", body: JSON.stringify(body) },
      );
      return ok(data);
    },
  );

  server.tool(
    "intervals_delete_chat_message",
    "Delete a chat message.",
    {
      chatId: z.number().int(),
      msgId: z.number().int(),
    },
    async ({ chatId, msgId }) => {
      await intervalsFetch(`/chats/${enc(chatId)}/messages/${enc(msgId)}`,
        { method: "DELETE" },
      );
      return ok({ deleted: msgId });
    },
  );

  server.tool(
    "intervals_mark_chat_message_seen",
    "Mark a chat message as seen.",
    {
      chatId: z.number().int(),
      msgId: z.number().int(),
    },
    async ({ chatId, msgId }) => {
      const data = await intervalsFetch(`/chats/${enc(chatId)}/messages/${enc(msgId)}/seen`,
        { method: "PUT" },
      );
      return ok(data);
    },
  );

  // === Misc ===

  server.tool(
    "intervals_list_pace_distances",
    "Get the global default pace-distance buckets.",
    {},
    async () => {
      const data = await intervalsFetch(`/pace_distances`);
      return ok(data);
    },
  );

  server.tool(
    "intervals_get_shared_event",
    "Fetch a shared event by id.",
    { id: z.number().int() },
    async ({ id }) => {
      const data = await intervalsFetch(`/shared-event/${enc(id)}`);
      return ok(data);
    },
  );
}
