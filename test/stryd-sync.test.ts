// Unit tests for the intervals→stryd sync diff + engine (fakes only).
import test from "node:test";
import assert from "node:assert/strict";
import {
  deleteStrydMapping,
  getStrydMapping,
  planStrydSync,
  runStrydSync,
  type DesiredWorkout,
} from "../src/stryd-sync-core.ts";
import {
  extractWorkoutFromDescription,
  renderWorkoutDescription,
} from "../src/workout-render.ts";
import {
  mapWorkoutToStryd,
  strydContentHash,
  StrydMappingError,
} from "../src/stryd-workout.ts";

const injected = {
  extractWorkout: extractWorkoutFromDescription,
  mapWorkout: mapWorkoutToStryd,
  contentHash: strydContentHash,
  isMappingError: (e: unknown): e is StrydMappingError =>
    e instanceof StrydMappingError,
  goal: "Sync my planned indoor workouts from Intervals.icu to Stryd",
};

const desired = (eventId: string, date: string, hash: string): DesiredWorkout =>
  ({
    eventId,
    date,
    hash,
    payload: {
      date,
      request_id: `wc-intervals-${eventId}-${hash}`,
      workout: { title: "T", desc: "d", type: "workout", surface: "treadmill", blocks: [] },
    },
  }) as DesiredWorkout;

test("diff: create/update/reschedule/delete/prune", () => {
  const actions = planStrydSync(
    [desired("1", "2027-01-05", "a"), desired("2", "2027-01-06", "b2"), desired("3", "2027-01-07", "c")],
    {
      "2": { strydWorkoutId: "s2", hash: "b1", date: "2027-01-06" },
      "3": { strydWorkoutId: "s3", hash: "c", date: "2027-01-08" },
      "4": { strydWorkoutId: "s4", hash: "d", date: "2027-01-09" },
      "5": { strydWorkoutId: "s5", hash: "e", date: "2026-12-30" },
    },
    "2027-01-01",
  );
  assert.deepEqual(
    actions.map((a) => a.kind),
    ["create", "update", "reschedule", "delete", "prune"],
  );
});

test("diff: unchanged is a no-op (idempotent)", () => {
  const actions = planStrydSync(
    [desired("1", "2027-01-05", "a")],
    { "1": { strydWorkoutId: "s1", hash: "a", date: "2027-01-05" } },
    "2027-01-01",
  );
  assert.equal(actions.length, 0);
});

function fakeKv() {
  const store = new Map<string, string>();
  return {
    store,
    get: async (k: string) => store.get(k) ?? null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
  } as unknown as KVNamespace & { store: Map<string, string> };
}

const treadmillWorkout = {
  version: 1,
  sport: "Run",
  target_metric: "power" as const,
  meta: { surface: "treadmill" as const },
  sections: [
    {
      name: "Main",
      steps: [
        { duration: { minutes: 30 }, target: { zone: 1 as const }, incline: 1 },
      ],
    },
  ],
};

test("engine: creates treadmill workout, second run no-ops, removal deletes", async () => {
  const kv = fakeKv();
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const event = {
    id: 169522026,
    name: "Easy 30min treadmill",
    category: "WORKOUT",
    type: "Run",
    indoor: true,
    start_date_local: "2027-01-03T07:00:00",
    description: renderWorkoutDescription(treadmillWorkout as never).description,
  };
  let events: Array<Record<string, unknown>> = [event];
  const deps = {
    ...injected,
    today: "2027-01-01",
    fetchEvents: async () => events,
    callTool: async (name: string, args: Record<string, unknown>) => {
      calls.push({ name, args });
      return name === "endurance_create_workout" ? { id: "999" } : { deleted: true };
    },
  };
  const r1 = await runStrydSync(kv, "u1", false, deps);
  assert.equal(r1.created, 1);
  assert.equal(calls[0].name, "endurance_create_workout");
  assert.match(String(calls[0].args.goal), /indoor/);

  const r2 = await runStrydSync(kv, "u1", false, deps);
  assert.equal(r2.created + r2.updated + r2.deleted, 0);
  assert.equal(calls.length, 1);

  // Changed workout → update. Update schema is flat with
  // `description` (not create's nested `desc`); `desc` 422s live.
  const changed = {
    ...treadmillWorkout,
    sections: [
      {
        name: "Main",
        steps: [
          { duration: { minutes: 40 }, target: { zone: 1 as const }, incline: 1 },
        ],
      },
    ],
  };
  events = [
    {
      ...event,
      description: renderWorkoutDescription(changed as never).description,
    },
  ];
  const rUp = await runStrydSync(kv, "u1", false, deps);
  assert.equal(rUp.updated, 1);
  assert.equal(calls[1].name, "endurance_update_workout");
  assert.equal(calls[1].args.workout_id, "999");
  assert.equal(typeof calls[1].args.description, "string");
  assert.equal("desc" in calls[1].args, false);
  assert.equal(calls[1].args.surface, "treadmill");

  events = [];
  const r3 = await runStrydSync(kv, "u1", false, deps);
  assert.equal(r3.deleted, 1);
  assert.equal(calls[2].name, "endurance_delete_workout");
  assert.equal(calls[2].args.workout_id, "999");
});

test("engine: outdoor skipped by default, synced with all-runs", async () => {
  const kv = fakeKv();
  const road = {
    ...treadmillWorkout,
    meta: { surface: "road" as const },
  };
  const event = {
    id: 42,
    name: "Easy road",
    category: "WORKOUT",
    type: "Run",
    start_date_local: "2027-01-03T07:00:00",
    description: renderWorkoutDescription(road as never).description,
  };
  const deps = {
    ...injected,
    today: "2027-01-01",
    fetchEvents: async () => [event],
    callTool: async () => ({ id: "1" }),
  };
  assert.equal((await runStrydSync(kv, "u1", false, deps)).created, 0);
  assert.equal((await runStrydSync(kv, "u1", true, deps)).created, 1);
});

import { isStrydMembershipError } from "../src/stryd-client.ts";

test("membership refusal classification", () => {
  assert.equal(
    isStrydMembershipError(new Error("Stryd MCP whoami: Membership required")),
    true,
  );
  assert.equal(
    isStrydMembershipError(new Error("active subscription needed")),
    true,
  );
  assert.equal(isStrydMembershipError(new Error("Stryd MCP x → 500: boom")), false);
  assert.equal(isStrydMembershipError("not a member"), true);
});

test("deleteStrydMapping clears the stored mapping", async () => {
  const kv = fakeKv();
  kv.store.set("stryd-sync:u1", JSON.stringify({ "1": { strydWorkoutId: "s1", hash: "a", date: "2027-01-05" } }));
  await deleteStrydMapping(kv, "u1");
  assert.deepEqual(await getStrydMapping(kv, "u1"), {});
  assert.equal(kv.store.has("stryd-sync:u1"), false);
});
