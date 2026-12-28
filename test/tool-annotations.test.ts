import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import {
  toolAnnotations,
  toolTitle,
  isClassifiedToolName,
} from "../src/tool-annotations.ts";

// Every tool name registered in src/*.ts, including the Oura list/get
// helper expansions and the dynamic connect_<provider> shims.
function allToolNames(): string[] {
  const names = new Set<string>();
  for (const file of readdirSync(new URL("../src", import.meta.url))) {
    if (!file.endsWith(".ts")) continue;
    const src = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
    for (const m of src.matchAll(/server\.tool\(\s*"([a-z0-9_]+)"/g)) {
      names.add(m[1]);
    }
    for (const m of src.matchAll(/listAndGet\(server, ouraFetch, "[a-z0-9_]+", "([a-z0-9_]+)"/g)) {
      names.add(`oura_list_${m[1]}`);
      names.add(`oura_get_${m[1]}`);
    }
  }
  for (const p of ["intervals", "hevy", "withings", "oura", "strava"]) {
    names.add(`connect_${p}`);
  }
  return [...names].sort();
}

test("every registered tool is deliberately classified", () => {
  const names = allToolNames();
  assert.ok(names.length > 200, `expected 200+ tools, found ${names.length}`);
  const unclassified = names.filter((n) => !isClassifiedToolName(n));
  assert.deepEqual(unclassified, []);
});

test("every tool gets a title and explicit boolean hints", () => {
  for (const name of allToolNames()) {
    const a = toolAnnotations(name);
    assert.ok(a.title.length > 0, name);
    for (const k of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
      assert.equal(typeof a[k], "boolean", `${name}.${k}`);
    }
    assert.ok(!(a.readOnlyHint && a.destructiveHint), `${name} contradictory`);
  }
});

test("reads are read-only, deletes/updates destructive, creates additive", () => {
  assert.equal(toolAnnotations("intervals_list_activities").readOnlyHint, true);
  assert.equal(toolAnnotations("intervals_get_activity").readOnlyHint, true);
  assert.equal(toolAnnotations("hevy_user_info").readOnlyHint, true);
  assert.equal(toolAnnotations("oura_list_daily_readiness").readOnlyHint, true);
  assert.equal(toolAnnotations("intervals_delete_event").destructiveHint, true);
  assert.equal(toolAnnotations("intervals_update_event").destructiveHint, true);
  assert.equal(toolAnnotations("intervals_apply_plan").destructiveHint, true);
  const create = toolAnnotations("intervals_create_event");
  assert.equal(create.readOnlyHint, false);
  assert.equal(create.destructiveHint, false);
});

test("ambiguous tools are pinned", () => {
  const flags = toolAnnotations("workoutcontext_feature_flags");
  assert.equal(flags.readOnlyHint, false);
  assert.equal(flags.destructiveHint, false);
  assert.equal(flags.idempotentHint, true);
  assert.equal(toolAnnotations("connect_hevy").readOnlyHint, false);
  assert.equal(toolAnnotations("debug_trace").readOnlyHint, false);
  assert.equal(toolAnnotations("hevy_sync_workout_to_intervals").readOnlyHint, false);
  assert.equal(toolAnnotations("setup_status").readOnlyHint, true);
  assert.equal(toolAnnotations("check_server_version").readOnlyHint, true);
});

test("titles are human-readable with provider prefix", () => {
  assert.equal(toolTitle("intervals_list_activities"), "Intervals.icu: List Activities");
  assert.equal(toolTitle("hevy_create_routine"), "Hevy: Create Routine");
  assert.equal(toolTitle("setup_status"), "Setup Status");
});
