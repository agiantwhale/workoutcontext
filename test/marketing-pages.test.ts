import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { MARKETING_ROUTES } from "../src/marketing-pages.ts";
import { TOOL_CATALOG } from "../src/generated/tool-catalog.ts";

test("every marketing page is indexable with canonical matching its route", () => {
  for (const [path, render] of Object.entries(MARKETING_ROUTES)) {
    const page = render(TOOL_CATALOG);
    assert.equal(page.seo.indexable, true, path);
    assert.equal(page.seo.canonicalPath, path, path);
    assert.ok(page.title.length > 10, path);
    assert.ok((page.seo.description ?? "").length > 50, path);
    assert.ok(page.body.includes("<h1>"), path);
  }
});

test("no marketing page advertises Strava (not enabled in prod)", () => {
  for (const [path, render] of Object.entries(MARKETING_ROUTES)) {
    const page = render(TOOL_CATALOG);
    // /tools quotes tool descriptions verbatim, which legitimately
    // mention Strava-sourced Intervals activities — that's not
    // advertising a Strava provider.
    if (path !== "/tools") assert.doesNotMatch(page.body, /strava/i, path);
    assert.doesNotMatch(page.title, /strava/i, path);
    assert.doesNotMatch(page.seo.description ?? "", /strava/i, path);
  }
});

test("tools page lists every catalogued tool", () => {
  const page = MARKETING_ROUTES["/tools"](TOOL_CATALOG);
  for (const tool of TOOL_CATALOG) {
    assert.ok(page.body.includes(tool.name), tool.name);
  }
});

test("tool catalog is fresh: every catalogued tool exists in src, no strava/stryd", () => {
  const src = readdirSync(new URL("../src", import.meta.url))
    .filter((f) => f.endsWith(".ts"))
    .map((f) => readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8"))
    .join("\n");
  for (const tool of TOOL_CATALOG) {
    assert.ok(!tool.name.startsWith("strava_"), tool.name);
    assert.ok(!tool.name.startsWith("stryd_"), tool.name);
    // Oura list/get names are templated from a base name in src.
    const base = tool.name.replace(/^oura_(list|get)_/, "");
    assert.ok(
      src.includes(`"${tool.name}"`) || src.includes(`"${base}"`),
      `${tool.name} not found in src — regenerate the catalog`,
    );
  }
  // And the reverse: plain registrations in src must be catalogued
  // (except strava/stryd, staging-only, excluded by design).
  const registered = new Set(
    [...src.matchAll(/\.tool\(\s*"([a-z_]+)",\s*"/g)].map((m) => m[1]),
  );
  const catalogued = new Set(TOOL_CATALOG.map((t) => t.name));
  for (const name of registered) {
    if (name.startsWith("strava_") || name.startsWith("stryd_")) continue;
    assert.ok(
      catalogued.has(name),
      `${name} registered but not catalogued — run scripts/generate-tool-catalog.mjs`,
    );
  }
});
