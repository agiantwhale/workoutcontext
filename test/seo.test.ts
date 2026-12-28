import test from "node:test";
import assert from "node:assert/strict";
import { seoHeadTags } from "../src/seo.ts";

test("default page is noindex with a keyword meta description", () => {
  const head = seoHeadTags();
  assert.match(head, /name="robots" content="noindex,nofollow"/);
  assert.match(head, /name="description" content="[^"]*Intervals\.icu[^"]*Hevy/);
  assert.doesNotMatch(head, /rel="canonical"/);
  assert.doesNotMatch(head, /application\/ld\+json/);
});

test("indexable page gets robots index and canonical", () => {
  const head = seoHeadTags({ indexable: true, canonicalPath: "/features" });
  assert.match(head, /name="robots" content="index,follow"/);
  assert.match(
    head,
    /rel="canonical" href="https:\/\/workoutcontext\.fit\/features"/,
  );
});

test("canonical is not emitted without indexable opt-in", () => {
  const head = seoHeadTags({ canonicalPath: "/settings" });
  assert.doesNotMatch(head, /rel="canonical"/);
});

test("jsonLd emits parseable SoftwareApplication schema", () => {
  const head = seoHeadTags({ indexable: true, canonicalPath: "/", jsonLd: true });
  const match = head.match(
    /<script type="application\/ld\+json">(.+)<\/script>/,
  );
  assert.ok(match);
  const parsed = JSON.parse(match[1]);
  assert.equal(parsed["@type"], "SoftwareApplication");
  assert.equal(parsed.offers.price, "0");
});

test("attribute values are escaped", () => {
  const head = seoHeadTags({ title: '"><script>alert(1)</script>' });
  assert.doesNotMatch(head, /content=""><script>/);
  assert.match(head, /&quot;&gt;&lt;script&gt;/);
});
