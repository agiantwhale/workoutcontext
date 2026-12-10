import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeCustomItemBody,
  normalizeSelectOptions,
} from "../src/custom-item-options.ts";

test("string options become {text, value: position}", () => {
  assert.deepEqual(normalizeSelectOptions(["Powerfin", "Yingfa", "Barefoot"]), [
    { text: "Powerfin", value: 1 },
    { text: "Yingfa", value: 2 },
    { text: "Barefoot", value: 3 },
  ]);
});

test("correct options pass through untouched", () => {
  const opts = [
    { text: "Powerfin", value: 10 },
    { text: "Barefoot", value: 20 },
  ];
  assert.deepEqual(normalizeSelectOptions(opts), opts);
});

test("label/name rename to text; string value becomes text", () => {
  assert.deepEqual(
    normalizeSelectOptions([
      { label: "Powerfin" },
      { name: "Yingfa", value: 5 },
      { value: "Barefoot" },
    ]),
    [
      { text: "Powerfin", value: 1 },
      { value: 5, text: "Yingfa" },
      { text: "Barefoot", value: 3 },
    ],
  );
});

test("body without options is unchanged; non-array options untouched", () => {
  const body = { type: "ACTIVITY_FIELD", content: { code: "X", type: "text" } };
  assert.equal(normalizeCustomItemBody(body), body);
  assert.equal(normalizeSelectOptions("nope"), "nope");
  const withOpts = {
    type: "ACTIVITY_FIELD",
    content: { code: "FinType", type: "select", options: ["Powerfin"] },
  };
  assert.deepEqual(normalizeCustomItemBody(withOpts).content.options, [
    { text: "Powerfin", value: 1 },
  ]);
});
