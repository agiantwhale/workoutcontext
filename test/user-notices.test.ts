import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AUTO_LABEL_SCOPE_NOTICE,
  appendNotices,
  isActivityWriteScopeError,
  pendingNotices,
} from "../src/user-notices.ts";

// Prod shape (Dec 29, 2026, athlete i421294): auto-label bulk interval
// PUT 403s because the grant lacks ACTIVITY:WRITE.
test("isActivityWriteScopeError: 403 naming the scope matches", () => {
  assert.equal(
    isActivityWriteScopeError({
      status: 403,
      body: "Missing scope ACTIVITY:WRITE",
      message: "Intervals PUT /activity/i1/intervals → 403: Missing scope ACTIVITY:WRITE",
    }),
    true,
  );
});

test("isActivityWriteScopeError: bare 403 / other status / non-object do not match", () => {
  assert.equal(isActivityWriteScopeError({ status: 403, body: "Forbidden" }), false);
  assert.equal(
    isActivityWriteScopeError({ status: 401, body: "ACTIVITY:WRITE" }),
    false,
  );
  assert.equal(isActivityWriteScopeError(new Error("ACTIVITY:WRITE")), false);
  assert.equal(isActivityWriteScopeError(null), false);
  assert.equal(isActivityWriteScopeError("ACTIVITY:WRITE"), false);
});

test("pendingNotices: recorded + auto-label on → notice", () => {
  assert.deepEqual(
    pendingNotices({
      syncs: { "intervals.intervals": true },
      autoLabelScopeMissingAt: 1798530000000,
    }),
    [AUTO_LABEL_SCOPE_NOTICE],
  );
});

test("pendingNotices: auto-label off silences it; nothing recorded → none", () => {
  assert.deepEqual(
    pendingNotices({
      syncs: { "intervals.intervals": false },
      autoLabelScopeMissingAt: 1798530000000,
    }),
    [],
  );
  assert.deepEqual(pendingNotices({ syncs: { "intervals.intervals": true } }), []);
  assert.deepEqual(pendingNotices({}), []);
});

test("appendNotices: appends after original blocks, originals untouched", () => {
  const result = { content: [{ type: "text", text: "{\"ok\":true}" }] };
  const out = appendNotices(result, ["notice one"]);
  assert.deepEqual(out, {
    content: [
      { type: "text", text: "{\"ok\":true}" },
      { type: "text", text: "notice one" },
    ],
  });
  assert.equal(result.content.length, 1);
});

test("appendNotices: no notices or no content array → passthrough", () => {
  const result = { content: [{ type: "text", text: "x" }] };
  assert.equal(appendNotices(result, []), result);
  const weird = { nope: true };
  assert.equal(appendNotices(weird, ["n"]), weird);
  assert.equal(appendNotices(null, ["n"]), null);
});

import { HEVY_SYNC_DEPRECATION_NOTICE } from "../src/user-notices.ts";

test("pendingNotices: hevy sync on → deprecation notice; off → none", () => {
  assert.deepEqual(pendingNotices({ syncs: { "hevy.intervals": true } }), [
    HEVY_SYNC_DEPRECATION_NOTICE,
  ]);
  assert.deepEqual(pendingNotices({ syncs: { "hevy.intervals": false } }), []);
  assert.match(HEVY_SYNC_DEPRECATION_NOTICE, /January 31, 2027/);
});
