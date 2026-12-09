// Unit tests for Retry-After parsing (Dec 9, 2026 — Intervals API
// Terms 9.2: one Retry-After-respecting retry on a 429).
// Run with: npm test   (node --test, type stripping — no build step)
import test from "node:test";
import assert from "node:assert/strict";
import {
  retryAfterMs,
  RETRY_AFTER_DEFAULT_MS,
  RETRY_AFTER_MAX_MS,
} from "../src/retry-after.ts";

const NOW = Date.parse("2026-12-09T00:00:00Z");

test("delta-seconds form", () => {
  assert.equal(retryAfterMs("2", NOW), 2000);
  assert.equal(retryAfterMs("0", NOW), 0);
  assert.equal(retryAfterMs(" 3 ", NOW), 3000);
});

test("HTTP-date form", () => {
  assert.equal(retryAfterMs("Wed, 09 Dec 2026 00:00:05 GMT", NOW), 5000);
});

test("past HTTP-date retries immediately", () => {
  assert.equal(retryAfterMs("Tue, 08 Dec 2026 23:59:00 GMT", NOW), 0);
});

test("missing or unparseable header falls back to the default", () => {
  assert.equal(retryAfterMs(null, NOW), RETRY_AFTER_DEFAULT_MS);
  assert.equal(retryAfterMs("", NOW), RETRY_AFTER_DEFAULT_MS);
  assert.equal(retryAfterMs("soon", NOW), RETRY_AFTER_DEFAULT_MS);
  assert.equal(retryAfterMs("-5", NOW), RETRY_AFTER_DEFAULT_MS);
});

test("long waits are capped", () => {
  assert.equal(retryAfterMs("3600", NOW), RETRY_AFTER_MAX_MS);
  assert.equal(
    retryAfterMs("Wed, 09 Dec 2026 01:00:00 GMT", NOW),
    RETRY_AFTER_MAX_MS,
  );
});
