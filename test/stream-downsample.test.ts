import test from "node:test";
import assert from "node:assert/strict";
import { downsampleStreams } from "../src/stream-downsample.ts";

test("short streams pass through untouched", () => {
  const data = [{ type: "watts", data: [1, 2, 3] }];
  const r = downsampleStreams(data, 10_000);
  assert.equal(r.downsampled, false);
  assert.equal(r.data, data);
  assert.equal(r.originalPoints, 3);
});

test("long streams are stride-sampled keeping first and last", () => {
  const values = Array.from({ length: 25_001 }, (_, i) => i);
  const r = downsampleStreams([{ type: "time", data: values }], 10_000);
  assert.equal(r.downsampled, true);
  assert.equal(r.stride, 3);
  assert.equal(r.originalPoints, 25_001);
  const out = (r.data as Array<{ data: number[] }>)[0].data;
  assert.equal(out[0], 0);
  assert.equal(out[out.length - 1], 25_000);
  assert.ok(out.length <= 10_001);
});

test("only over-long streams are sampled; shape preserved", () => {
  const data = [
    { type: "time", data: Array.from({ length: 100 }, (_, i) => i) },
    { type: "watts", data: [200, 201], name: "Power" },
    { type: "latlng", data: null },
    "junk",
  ];
  const r = downsampleStreams(data, 50);
  assert.equal(r.downsampled, true);
  const streams = r.data as Array<Record<string, unknown>>;
  assert.equal((streams[1].data as number[]).length, 2);
  assert.equal(streams[1].name, "Power");
  assert.equal(streams[2].data, null);
  assert.equal(streams[3], "junk");
});

test("non-array payloads pass through", () => {
  const r = downsampleStreams({ error: "nope" }, 100);
  assert.equal(r.downsampled, false);
  assert.deepEqual(r.data, { error: "nope" });
});
