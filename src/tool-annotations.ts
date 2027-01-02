// Tool titles + safety annotations for every registered MCP tool.
//
// Why: the Claude Connectors Directory requires a `title` and a
// `readOnlyHint` or `destructiveHint` on every tool, and ChatGPT's
// directory wants explicit readOnly/destructive/openWorld booleans.
// Annotations also drive client UX beyond listing: Claude runs
// readOnlyHint tools without per-call confirmation and always prompts
// for destructive ones, so the classification must be honest — a write
// tool marked read-only would skip the user's approval.
//
// Classification is by tool name, applied centrally in the server.tool
// wrapper in index.ts so new tools are annotated automatically. The
// verb sets below are the contract; test/tool-annotations.test.ts
// asserts every catalogued tool lands in a deliberate bucket and pins
// the ambiguous cases (feature flags, connect shims, syncs).
//
// Pure module (no relative imports) so node --test can load it.

export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

// Verbs (second name segment, or first for unprefixed tools) that only
// read. `download`/`calc`/`explore` read upstream data; `user`/`workout`
// cover hevy_user_info / hevy_workout_count / hevy_workout_events.
const READ_VERBS = new Set([
  "get",
  "list",
  "search",
  "download",
  "calc",
  "explore",
  "user",
  "workout",
  "personal",
]);

// Whole-name reads that don't fit the verb pattern.
const READ_NAMES = new Set(["check_server_version", "setup_status"]);

// Verbs that overwrite or remove existing data. `update` is destructive
// in the MCP sense (may overwrite), even though most updates are
// partial. `apply` (training plans) replaces calendar content;
// `replace`/`split` restructure existing records.
const DESTRUCTIVE_VERBS = new Set([
  "delete",
  "update",
  "apply",
  "replace",
  "split",
]);

// Creates and other additive writes: not read-only, not destructive.
const CREATE_VERBS = new Set([
  "create",
  "duplicate",
  "log",
  "save",
  "send",
  "star",
  "mark",
  "label",
  "tag",
  "set",
  "sync",
]);

const PROVIDER_LABELS: Record<string, string> = {
  intervals: "Intervals.icu",
  hevy: "Hevy",
  withings: "Withings",
  oura: "Oura",
  strava: "Strava",
  stryd: "Stryd",
  workoutcontext: "WorkoutContext",
};

const ACRONYMS: Record<string, string> = {
  hr: "HR",
  hrv: "HRV",
  ftp: "FTP",
  json: "JSON",
  id: "ID",
  ids: "IDs",
  rpe: "RPE",
  spo2: "SpO2",
  vo2max: "VO2max",
  icu: "ICU",
};

export function toolTitle(name: string): string {
  const parts = name.split("_");
  const provider = PROVIDER_LABELS[parts[0]];
  const rest = provider ? parts.slice(1) : parts;
  const words = rest.map(
    (w) => ACRONYMS[w] ?? w.charAt(0).toUpperCase() + w.slice(1),
  );
  return provider ? `${provider}: ${words.join(" ")}` : words.join(" ");
}

export function toolAnnotations(name: string): ToolAnnotations {
  const title = toolTitle(name);
  // Every tool talks to an external provider API (or, for debug_trace,
  // files a GitHub issue): open world.
  const base = { title, openWorldHint: true };

  if (name.startsWith("connect_")) {
    // Mints a single-use onboarding token: a write, but additive.
    return { ...base, readOnlyHint: false, destructiveHint: false, idempotentHint: false };
  }
  if (name === "debug_trace") {
    return { ...base, readOnlyHint: false, destructiveHint: false, idempotentHint: false };
  }
  if (name === "workoutcontext_feature_flags") {
    // Mixed get/set in one tool: not read-only. Flipping a flag is
    // reversible and repeat calls converge, so not destructive and
    // idempotent.
    return { ...base, readOnlyHint: false, destructiveHint: false, idempotentHint: true };
  }
  if (READ_NAMES.has(name)) {
    return { ...base, readOnlyHint: true, destructiveHint: false, idempotentHint: true };
  }

  const parts = name.split("_");
  const verb = PROVIDER_LABELS[parts[0]] ? parts[1] : parts[0];

  if (READ_VERBS.has(verb)) {
    return { ...base, readOnlyHint: true, destructiveHint: false, idempotentHint: true };
  }
  if (DESTRUCTIVE_VERBS.has(verb)) {
    // Deletes and updates converge on repeat with the same arguments
    // (second delete 404s rather than deleting more), but marking
    // idempotent would invite silent retries of destructive calls;
    // keep it false.
    return { ...base, readOnlyHint: false, destructiveHint: true, idempotentHint: false };
  }
  if (CREATE_VERBS.has(verb)) {
    return { ...base, readOnlyHint: false, destructiveHint: false, idempotentHint: false };
  }
  // Unknown verb: fail safe. Treat as a destructive write so clients
  // prompt, and let the catalog test flag it for classification.
  return { ...base, readOnlyHint: false, destructiveHint: true, idempotentHint: false };
}

// True when the name's verb is one the classifier deliberately knows.
// The catalog test uses this to catch new tools with novel verbs.
export function isClassifiedToolName(name: string): boolean {
  if (
    name.startsWith("connect_") ||
    name === "debug_trace" ||
    name === "workoutcontext_feature_flags" ||
    READ_NAMES.has(name)
  ) {
    return true;
  }
  const parts = name.split("_");
  const verb = PROVIDER_LABELS[parts[0]] ? parts[1] : parts[0];
  return READ_VERBS.has(verb) || DESTRUCTIVE_VERBS.has(verb) || CREATE_VERBS.has(verb);
}
