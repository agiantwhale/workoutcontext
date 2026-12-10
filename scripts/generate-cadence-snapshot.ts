// Regenerate src/cadence-map-snapshot.ts from the canonical published
// files (exercise library by Wavio, built on wger's exercise data,
// CC BY-SA 4.0):
//   https://wavio.co/exercises/mappings/hevy.json
//   https://wavio.co/exercises/exercises.json
// Run with: node scripts/generate-cadence-snapshot.ts
// (node type-stripping; imports the same buildCadenceMap the worker
// uses at runtime, so the snapshot can never drift in shape.)
//
// The snapshot is only a fallback for when the runtime fetch and the
// KV cache are both unavailable (src/cadence-map.ts) — refresh it on
// deploys so the fallback stays close to canonical.

import { writeFileSync } from "node:fs";
import { buildCadenceMap } from "../src/cadence-strength.ts";

const MAPPING_URL = "https://wavio.co/exercises/mappings/hevy.json";
const EXERCISES_URL = "https://wavio.co/exercises/exercises.json";

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
  return res.json();
}

const [mapping, exercises] = await Promise.all([
  fetchJson(MAPPING_URL),
  fetchJson(EXERCISES_URL),
]);
const { map, exercisesRevision } = buildCadenceMap(mapping, exercises);
const ids = Object.keys(map).sort();
const generatedAt = new Date().toISOString();

const lines = ids.map((id) => {
  const e = map[id];
  const parts = [
    `c: ${JSON.stringify(e.c)}`,
    `m: ${JSON.stringify(e.m)}`,
    `t: ${JSON.stringify(e.t)}`,
  ];
  if (e.p) parts.push("p: true");
  if (e.i) parts.push(`i: ${e.i}`);
  return `  ${JSON.stringify(id)}: { ${parts.join(", ")} },`;
});

const out = `// GENERATED — do not edit. Regenerate with:
//   node scripts/generate-cadence-snapshot.ts
//
// Bundled fallback for the canonical Hevy → Cadence map, used only
// when the runtime fetch and the KV cache are both unavailable
// (src/cadence-map.ts).
//
// Attribution: the data in this file is derived from the exercise
// library by Wavio (https://wavio.co/exercises/), built on wger's
// exercise data (https://wger.de), via
//   ${MAPPING_URL}
//   ${EXERCISES_URL}
// and is licensed under CC BY-SA 4.0
// (https://creativecommons.org/licenses/by-sa/4.0/). The rest of
// this repository is MIT-licensed; this file's data is not.

import type { CadenceMap } from "./cadence-strength.js";

export const CADENCE_MAP_SNAPSHOT_META = {
  generatedAt: ${JSON.stringify(generatedAt)},
  exercisesRevision: ${exercisesRevision ?? "null"},
  mapped: ${ids.length},
} as const;

export const CADENCE_MAP_SNAPSHOT: CadenceMap = {
${lines.join("\n")}
};
`;

writeFileSync(
  new URL("../src/cadence-map-snapshot.ts", import.meta.url),
  out,
);
console.log(
  `wrote src/cadence-map-snapshot.ts: ${ids.length} mapped, ` +
    `exercises revision ${exercisesRevision}, generated ${generatedAt}`,
);
