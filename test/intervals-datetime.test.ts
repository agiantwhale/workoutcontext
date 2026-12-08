// Unit tests for the Intervals date/datetime normalizer.
// Intervals parses naive local datetimes only — a Z suffix or a numeric
// offset 422s — so every date param sent to Intervals is normalized first.
// Run with: npm test   (node --test, type stripping — no build step)
import test from "node:test";
import assert from "node:assert/strict";
import { normalizeIntervalsDate, normalizeIntervalsDateTime } from "../src/intervals-datetime.ts";

test("bare dates pass through unchanged", () => {
  assert.equal(normalizeIntervalsDateTime("2026-12-07"), "2026-12-07");
});

test("naive datetimes pass through unchanged", () => {
  assert.equal(
    normalizeIntervalsDateTime("2026-12-07T00:00:00"),
    "2026-12-07T00:00:00",
  );
});

test("fractional seconds are trimmed, naive otherwise unchanged", () => {
  assert.equal(
    normalizeIntervalsDateTime("2026-12-07T00:00:00.123"),
    "2026-12-07T00:00:00",
  );
});

test("positive offset is stripped, wall time kept (Dec 7 prod 422)", () => {
  assert.equal(
    normalizeIntervalsDateTime("2026-12-07T00:00:00+05:30"),
    "2026-12-07T00:00:00",
  );
  assert.equal(
    normalizeIntervalsDateTime("2026-12-07T23:59:59+05:30"),
    "2026-12-07T23:59:59",
  );
});

test("negative and colon-less offsets are stripped", () => {
  assert.equal(
    normalizeIntervalsDateTime("2026-12-07T09:00:00-04:00"),
    "2026-12-07T09:00:00",
  );
  assert.equal(
    normalizeIntervalsDateTime("2026-12-07T09:00:00+0530"),
    "2026-12-07T09:00:00",
  );
});

test("Z suffix is stripped, wall time kept (Dec 7 prod 422)", () => {
  assert.equal(
    normalizeIntervalsDateTime("2026-12-06T18:30:00Z"),
    "2026-12-06T18:30:00",
  );
  assert.equal(
    normalizeIntervalsDateTime("2026-12-07T18:29:59Z"),
    "2026-12-07T18:29:59",
  );
});

test("space-separated datetimes become T-separated", () => {
  assert.equal(
    normalizeIntervalsDateTime("2026-12-07 00:00:00"),
    "2026-12-07T00:00:00",
  );
});

test("missing seconds are filled with :00", () => {
  assert.equal(
    normalizeIntervalsDateTime("2026-12-07T00:00+05:30"),
    "2026-12-07T00:00:00",
  );
});

test("date-only variant truncates datetimes to the date", () => {
  assert.equal(normalizeIntervalsDate("2026-12-01T00:00:00+05:30"), "2026-12-01");
  assert.equal(normalizeIntervalsDate("2026-12-05T23:59:59Z"), "2026-12-05");
  assert.equal(normalizeIntervalsDate("2026-12-01"), "2026-12-01");
  assert.equal(normalizeIntervalsDate("yesterday"), "yesterday");
});

test("unrecognized values pass through unchanged for Intervals to reject", () => {
  assert.equal(normalizeIntervalsDateTime("yesterday"), "yesterday");
  assert.equal(normalizeIntervalsDateTime(""), "");
  assert.equal(normalizeIntervalsDateTime("2026-13-40"), "2026-13-40");
});
