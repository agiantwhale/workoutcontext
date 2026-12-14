// Unit tests for the library list cap (Dec 8, 2026 — DO memory-limit
// resets from one user's huge unpaginated library).
// Run with: npm test   (node --test, type stripping — no build step)
import test from "node:test";
import assert from "node:assert/strict";
import {
  applyLibraryCap,
  clampLimit,
  clampOffset,
  LIBRARY_DEFAULT_LIMIT,
  LIBRARY_MAX_LIMIT,
} from "../src/library-paging.ts";

const make = (n: number, folderId = 1) =>
  Array.from({ length: n }, (_, i) => ({ id: i, folder_id: folderId }));

test("default limit is 100", () => {
  assert.equal(LIBRARY_DEFAULT_LIMIT, 100);
  assert.equal((applyLibraryCap(make(150)) as unknown[]).length, 100);
});

test("explicit limit and offset page through the list", () => {
  const page = applyLibraryCap(make(250), { limit: 100, offset: 100 }) as Array<{ id: number }>;
  assert.equal(page.length, 100);
  assert.equal(page[0].id, 100);
  assert.equal(page[99].id, 199);
  const tail = applyLibraryCap(make(250), { limit: 100, offset: 200 }) as unknown[];
  assert.equal(tail.length, 50);
});

test("limit clamps to [1, 500]", () => {
  assert.equal(LIBRARY_MAX_LIMIT, 500);
  assert.equal((applyLibraryCap(make(600), { limit: 9999 }) as unknown[]).length, 500);
  assert.equal((applyLibraryCap(make(10), { limit: 0 }) as unknown[]).length, 1);
  assert.equal(clampLimit(undefined), 100);
  assert.equal(clampLimit(NaN), 100);
});

test("offset clamps to >= 0", () => {
  assert.equal(clampOffset(undefined), 0);
  assert.equal(clampOffset(-5), 0);
  assert.equal((applyLibraryCap(make(10), { offset: 50 }) as unknown[]).length, 0);
});

test("folder filter matches folder_id, then pages", () => {
  const items = [...make(3, 7), ...make(2, 9)];
  const filtered = applyLibraryCap(items, { folderId: 9 }) as unknown[];
  assert.equal(filtered.length, 2);
  const paged = applyLibraryCap(items, { folderId: 7, limit: 2 }) as unknown[];
  assert.equal(paged.length, 2);
});

test("non-array input passes through unchanged", () => {
  const obj = { error: "nope" };
  assert.equal(applyLibraryCap(obj), obj);
  assert.equal(applyLibraryCap(null), null);
  assert.deepEqual(applyLibraryCap([]), []);
});

import { slimFolder, slimFolders } from "../src/library-paging.ts";

const planFolder = {
  id: 42,
  name: "Marathon Plan",
  type: "PLAN",
  num_workouts: 3,
  duration_weeks: 12,
  children: [
    { id: 43, name: "Week 1", workouts: [{ id: 1, description: "- 60m Z1" }] },
    { id: 44, name: "Week 2", workouts: [{ id: 2 }, { id: 3 }] },
  ],
  workouts: [{ id: 1 }, { id: 2 }, { id: 3 }],
};

test("slimFolder strips embedded arrays, adds counts, keeps scalars", () => {
  const slim = slimFolder(planFolder) as Record<string, unknown>;
  assert.equal(slim.id, 42);
  assert.equal(slim.name, "Marathon Plan");
  assert.equal(slim.type, "PLAN");
  assert.equal(slim.num_workouts, 3);
  assert.equal(slim.duration_weeks, 12);
  assert.equal(slim.children, undefined);
  assert.equal(slim.workouts, undefined);
  assert.equal(slim.children_count, 2);
  assert.equal(slim.workouts_count, 3);
  // Original untouched (opt-in path returns it as fetched).
  assert.equal(planFolder.children.length, 2);
});

test("slimFolder leaves empty/absent arrays and non-objects alone", () => {
  const empty = slimFolder({ id: 1, children: [] }) as Record<string, unknown>;
  assert.equal(empty.children, undefined);
  assert.equal(empty.children_count, 0);
  assert.deepEqual(slimFolder({ id: 2, name: "x" }), { id: 2, name: "x" });
  assert.equal(slimFolder(null), null);
  assert.equal(slimFolder("nope"), "nope");
});

test("slimFolders maps arrays, passes non-arrays through", () => {
  const out = slimFolders([planFolder, { id: 7 }]) as Array<Record<string, unknown>>;
  assert.equal(out[0].children_count, 2);
  assert.deepEqual(out[1], { id: 7 });
  const obj = { error: "nope" };
  assert.equal(slimFolders(obj), obj);
});
