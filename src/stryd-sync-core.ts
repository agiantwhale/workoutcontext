// Pure intervals→stryd sync core: diff + engine with injected I/O.
// No value imports (type-only), so node --test can load it directly.
// Production wiring lives in stryd-sync.ts.

import type { StoredWorkoutJson } from "./workout-render.js";
import type { StrydCreatePayload } from "./stryd-workout.js";

export interface StrydMappingEntry {
  strydWorkoutId: string;
  hash: string;
  date: string;
}
export type StrydMapping = Record<string, StrydMappingEntry>;

export interface DesiredWorkout {
  eventId: string;
  date: string;
  hash: string;
  payload: StrydCreatePayload;
}

export type StrydSyncAction =
  | { kind: "create"; desired: DesiredWorkout }
  | { kind: "update"; desired: DesiredWorkout; entry: StrydMappingEntry }
  | { kind: "reschedule"; desired: DesiredWorkout; entry: StrydMappingEntry }
  | { kind: "delete"; eventId: string; entry: StrydMappingEntry }
  | { kind: "prune"; eventId: string; entry: StrydMappingEntry };

// Pure diff. today = YYYY-MM-DD in the athlete's timezone (caller
// supplies; event dates are local dates from start_date_local).
export function planStrydSync(
  desired: DesiredWorkout[],
  mapping: StrydMapping,
  today: string,
): StrydSyncAction[] {
  const actions: StrydSyncAction[] = [];
  const desiredIds = new Set(desired.map((d) => d.eventId));
  for (const d of desired) {
    const entry = mapping[d.eventId];
    if (!entry) {
      actions.push({ kind: "create", desired: d });
    } else if (entry.hash !== d.hash) {
      actions.push({ kind: "update", desired: d, entry });
      if (entry.date !== d.date) {
        actions.push({ kind: "reschedule", desired: d, entry });
      }
    } else if (entry.date !== d.date) {
      actions.push({ kind: "reschedule", desired: d, entry });
    }
  }
  for (const [eventId, entry] of Object.entries(mapping)) {
    if (desiredIds.has(eventId)) continue;
    // Past entries are done/expired: prune locally, never delete in
    // Stryd (done workouts refuse deletion and history should stay).
    actions.push(
      entry.date < today
        ? { kind: "prune", eventId, entry }
        : { kind: "delete", eventId, entry },
    );
  }
  return actions;
}

const RUN_TYPES = new Set(["Run", "VirtualRun", "TrailRun"]);

export function isSyncableEvent(
  event: Record<string, unknown>,
  workout: StoredWorkoutJson | null,
  allRuns: boolean,
): boolean {
  if (!workout) return false;
  if (event.category !== "WORKOUT") return false;
  const type = typeof event.type === "string" ? event.type : workout.sport;
  if (!RUN_TYPES.has(type) && workout.sport !== "Run") return false;
  // Default scope is the event's own Indoor flag (Intervals calendar
  // checkbox), not workout meta — a treadmill session planned in the
  // Intervals UI syncs without any WorkoutContext metadata.
  if (!allRuns && event.indoor !== true) return false;
  return true;
}

function mappingKey(userId: string): string {
  return `stryd-sync:${userId}`;
}

// Cleared on Stryd disconnect and account delete: a mapping left behind
// would point at workout IDs in the old Stryd account if the user
// reconnects a different one (Jae, Jan 2, 2027).
export async function deleteStrydMapping(
  kv: KVNamespace,
  userId: string,
): Promise<void> {
  await kv.delete(mappingKey(userId));
}

export async function getStrydMapping(
  kv: KVNamespace,
  userId: string,
): Promise<StrydMapping> {
  const raw = await kv.get(mappingKey(userId));
  if (!raw) return {};
  try {
    return JSON.parse(raw) as StrydMapping;
  } catch {
    return {};
  }
}

async function setStrydMapping(
  kv: KVNamespace,
  userId: string,
  mapping: StrydMapping,
): Promise<void> {
  await kv.put(mappingKey(userId), JSON.stringify(mapping));
}

export interface StrydSyncResult {
  ok: boolean;
  message: string;
  created: number;
  updated: number;
  deleted: number;
  skipped: number;
}

export interface StrydSyncDeps {
  fetchEvents: (oldest: string, newest: string) => Promise<Array<Record<string, unknown>>>;
  callTool: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>;
  today: string;
  // Injected so this module stays pure/importable under node --test
  // (value imports of .js paths don't resolve there).
  extractWorkout: (description: unknown) => StoredWorkoutJson | null;
  mapWorkout: (input: {
    workout: StoredWorkoutJson;
    title: string;
    date: string;
    eventId: string;
    caption?: string;
    indoor?: boolean;
  }) => StrydCreatePayload;
  contentHash: (workout: StrydCreatePayload["workout"]) => string;
  isMappingError: (e: unknown) => e is { unmappable: string[] };
  goal: string;
}

function addDays(ymd: string, days: number): string {
  const d = new Date(`${ymd}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Core engine with injected I/O (unit-tested with fakes).
export async function runStrydSync(
  kv: KVNamespace,
  userId: string,
  allRuns: boolean,
  deps: StrydSyncDeps,
): Promise<StrydSyncResult> {
  const horizon = addDays(deps.today, 14);
  const events = await deps.fetchEvents(deps.today, horizon);
  const desired: DesiredWorkout[] = [];
  const skippedReasons: string[] = [];

  for (const event of events) {
    const startLocal = String(event.start_date_local ?? "");
    const date = startLocal.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date < deps.today || date > horizon) {
      continue;
    }
    const workout = deps.extractWorkout(event.description);
    if (!isSyncableEvent(event, workout, allRuns)) continue;
    const eventId = String(event.id);
    try {
      const payload = deps.mapWorkout({
        workout: workout as StoredWorkoutJson,
        title: String(event.name ?? "Run workout"),
        date,
        eventId,
        caption: (workout as StoredWorkoutJson).caption,
        indoor: event.indoor === true,
      });
      desired.push({
        eventId,
        date,
        hash: deps.contentHash(payload.workout),
        payload,
      });
    } catch (e) {
      if (deps.isMappingError(e)) {
        skippedReasons.push(`${String(event.name ?? eventId)}: ${e.unmappable.join(", ")}`);
      } else {
        throw e;
      }
    }
  }

  const mapping = await getStrydMapping(kv, userId);
  const actions = planStrydSync(desired, mapping, deps.today);
  const next: StrydMapping = { ...mapping };
  let created = 0;
  let updated = 0;
  let deleted = 0;
  const errors: string[] = [];

  for (const action of actions) {
    try {
      if (action.kind === "create") {
        const res = await deps.callTool("endurance_create_workout", {
          goal: deps.goal,
          date: action.desired.date,
          request_id: action.desired.payload.request_id,
          workout: action.desired.payload.workout,
        });
        const id = String(res.id ?? "");
        if (!id) throw new Error("create returned no workout id");
        next[action.desired.eventId] = {
          strydWorkoutId: id,
          hash: action.desired.hash,
          date: action.desired.date,
        };
        created++;
      } else if (action.kind === "update") {
        const w = action.desired.payload.workout;
        // Update schema differs from create: flat fields, the
        // description field is `description` (create nests `desc`
        // under workout), and surface is a plain enum — omit it when
        // null (create accepts null, update rejects it). Verified
        // live Jan 1, 2027: `desc` 422s as an additional property.
        await deps.callTool("endurance_update_workout", {
          goal: deps.goal,
          workout_id: action.entry.strydWorkoutId,
          title: w.title,
          description: w.desc,
          type: w.type,
          ...(w.surface ? { surface: w.surface } : {}),
          blocks: w.blocks,
        });
        next[action.desired.eventId] = {
          ...action.entry,
          hash: action.desired.hash,
          date: action.desired.date,
        };
        updated++;
      } else if (action.kind === "reschedule") {
        await deps.callTool("endurance_reschedule_workout", {
          goal: deps.goal,
          workout_id: action.entry.strydWorkoutId,
          date: action.desired.date,
        });
        next[action.desired.eventId] = {
          ...next[action.desired.eventId],
          date: action.desired.date,
        };
        updated++;
      } else if (action.kind === "delete") {
        await deps.callTool("endurance_delete_workout", {
          goal: deps.goal,
          workout_id: action.entry.strydWorkoutId,
        });
        delete next[action.eventId];
        deleted++;
      } else {
        delete next[action.eventId];
      }
    } catch (e) {
      errors.push(
        `${action.kind} ${"desired" in action ? action.desired.eventId : action.eventId}: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  }

  await setStrydMapping(kv, userId, next);
  const skipped = skippedReasons.length;
  const ok = errors.length === 0;
  const parts = [
    `created ${created}, updated ${updated}, deleted ${deleted}`,
  ];
  if (skipped > 0) parts.push(`skipped ${skipped} (${skippedReasons.join("; ")})`);
  if (errors.length > 0) parts.push(`errors: ${errors.join("; ")}`);
  return { ok, message: parts.join(". "), created, updated, deleted, skipped };
}

