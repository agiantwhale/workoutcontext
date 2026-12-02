import test from "node:test";
import assert from "node:assert/strict";
import {
  clampKvPutOptions,
  withClampedKvExpiration,
  type KvNamespaceLike,
  type KvPutOptions,
} from "../src/kv-clamp.ts";

const NOW = 1_796_178_000;

test("clampKvPutOptions: undefined and empty options pass through untouched", () => {
  assert.equal(clampKvPutOptions(undefined, NOW), undefined);
  const empty: KvPutOptions = {};
  assert.equal(clampKvPutOptions(empty, NOW), empty);
});

test("clampKvPutOptions: expiration comfortably in the future is untouched", () => {
  const options: KvPutOptions = { expiration: NOW + 120 };
  assert.equal(clampKvPutOptions(options, NOW), options);
  const edge: KvPutOptions = { expiration: NOW + 61 };
  assert.equal(clampKvPutOptions(edge, NOW), edge);
});

test("clampKvPutOptions: expiration under the minimum is bumped to now+61", () => {
  // The observed failure: a grant expiring ~34s out.
  const options: KvPutOptions = { expiration: NOW + 34 };
  const clamped = clampKvPutOptions(options, NOW);
  assert.notEqual(clamped, options);
  assert.equal(clamped?.expiration, NOW + 61);
  // Input is not mutated.
  assert.equal(options.expiration, NOW + 34);
});

test("clampKvPutOptions: expiration at exactly 60s is also bumped (clock-skew margin)", () => {
  const clamped = clampKvPutOptions({ expiration: NOW + 60 }, NOW);
  assert.equal(clamped?.expiration, NOW + 61);
});

test("clampKvPutOptions: past expiration is bumped, not dropped", () => {
  const clamped = clampKvPutOptions({ expiration: NOW - 10 }, NOW);
  assert.equal(clamped?.expiration, NOW + 61);
});

test("clampKvPutOptions: small expirationTtl is bumped, 60+ is untouched", () => {
  assert.equal(clampKvPutOptions({ expirationTtl: 30 }, NOW)?.expirationTtl, 61);
  assert.equal(clampKvPutOptions({ expirationTtl: 60 }, NOW)?.expirationTtl, 61);
  const ok: KvPutOptions = { expirationTtl: 300 };
  assert.equal(clampKvPutOptions(ok, NOW), ok);
});

test("clampKvPutOptions: metadata survives clamping", () => {
  const clamped = clampKvPutOptions({ expiration: NOW + 10, metadata: { a: 1 } }, NOW);
  assert.deepEqual(clamped?.metadata, { a: 1 });
  assert.equal(clamped?.expiration, NOW + 61);
});

test("withClampedKvExpiration: put clamps, everything else delegates", async () => {
  const puts: Array<{ key: string; value: unknown; options: KvPutOptions | undefined }> = [];
  const calls: string[] = [];
  const fake: KvNamespaceLike = {
    get: async (key) => {
      calls.push(`get:${key}`);
      return "v";
    },
    getWithMetadata: async (key) => {
      calls.push(`getWithMetadata:${key}`);
      return null;
    },
    put: async (key, value, options) => {
      puts.push({ key, value, options });
    },
    delete: async (key) => {
      calls.push(`delete:${key}`);
    },
    list: async () => {
      calls.push("list");
      return { keys: [], list_complete: true, cacheStatus: null };
    },
  };

  const wrapped = withClampedKvExpiration(fake);
  const liveNow = Math.floor(Date.now() / 1000);
  await wrapped.put("grant:1", "data", { expiration: liveNow + 34 });
  await wrapped.put("grant:2", "data", { expiration: liveNow + 3600 });
  await wrapped.put("plain", "data");
  await wrapped.get("k1", { type: "json" });
  await wrapped.getWithMetadata("k2");
  await wrapped.delete("k3");
  await wrapped.list({ prefix: "grant:" });

  assert.equal(puts.length, 3);
  // Near-expiry put was clamped (using the live clock, so just check the
  // lead is at least the minimum rather than an exact value).
  const first = puts[0].options;
  assert.ok(
    first?.expiration !== undefined &&
      first.expiration - Math.floor(Date.now() / 1000) >= 60,
  );
  // Far-future put passed through with the same options object.
  assert.equal(puts[1].options?.expiration, liveNow + 3600);
  assert.equal(puts[2].options, undefined);
  assert.deepEqual(calls, [
    "get:k1",
    "getWithMetadata:k2",
    "delete:k3",
    "list",
  ]);
});
