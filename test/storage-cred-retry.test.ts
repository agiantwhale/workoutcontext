import test from "node:test";
import assert from "node:assert/strict";
import {
  CRED_PROPAGATION_DELAYS_MS,
  getCredWithPropagationRetry,
} from "../src/storage.ts";

// Minimal KV stub: get() returns queued values in order, then repeats
// the last one. Records the key of every read.
function fakeKv(values: (string | null)[]) {
  const keys: string[] = [];
  let i = 0;
  const kv = {
    get: async (key: string) => {
      keys.push(key);
      const v = values[Math.min(i, values.length - 1)];
      i++;
      return v;
    },
  };
  return { kv: kv as unknown as KVNamespace, keys };
}

const CRED = JSON.stringify({
  apiKey: "",
  providerUserId: "i281120",
  displayName: "Christophe B",
  tokens: { accessToken: "tok", refreshToken: "", expiresAt: 9999999999999 },
});

test("present cred returns on first read, no sleeps", async () => {
  const { kv, keys } = fakeKv([CRED]);
  const sleeps: number[] = [];
  const cred = await getCredWithPropagationRetry(kv, "u1", "intervals", [1, 2], async (ms) => {
    sleeps.push(ms);
  });
  assert.equal(cred?.providerUserId, "i281120");
  assert.deepEqual(keys, ["cred:u1:intervals"]);
  assert.deepEqual(sleeps, []);
});

test("null then present: polls with the given backoff until visible", async () => {
  const { kv, keys } = fakeKv([null, null, CRED]);
  const sleeps: number[] = [];
  const cred = await getCredWithPropagationRetry(kv, "u1", "intervals", [5, 10, 20], async (ms) => {
    sleeps.push(ms);
  });
  assert.equal(cred?.providerUserId, "i281120");
  assert.equal(keys.length, 3);
  assert.deepEqual(sleeps, [5, 10]);
});

test("never appears: exhausts delays and returns null", async () => {
  const { kv, keys } = fakeKv([null]);
  const sleeps: number[] = [];
  const cred = await getCredWithPropagationRetry(kv, "u1", "intervals", [5, 10], async (ms) => {
    sleeps.push(ms);
  });
  assert.equal(cred, null);
  assert.equal(keys.length, 3);
  assert.deepEqual(sleeps, [5, 10]);
});

test("default delays outlast the ~60s KV negative-cache window", () => {
  const total = CRED_PROPAGATION_DELAYS_MS.reduce((a, b) => a + b, 0);
  assert.ok(total >= 60_000, `total ${total}ms < 60s`);
});
