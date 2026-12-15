// Activity-interval auto-labeler (issue #163).
//
// Pure derivation: a stored structured workout JSON + the activity's
// streams -> a label spec built directly from the plan. No I/O; the tool
// handler in intervals.ts does the fetching and the one bulk write.
//
// Design: labels describe intent, not execution — the plan is the
// authority for (type, label). One logic: each plan step maps to one
// interval, in order — the watch's laps when they exist (the Nth lap is
// the Nth plan step), otherwise the plan's steps resolved to exact time
// windows through the streams (distance steps via the distance stream,
// duration steps cumulative). Time past the plan is always recovery:
// merged into the final recovery interval when the last plan step is
// recovery, otherwise a new recovery interval. Adjacent same-type steps
// are merged into one interval labeled with the last plan step's label,
// because Intervals merges adjacent same-type blocks on write.

// Type-only import (erased at runtime): this module imports no values, so
// it stays unit-testable under node --test type stripping, like
// activity-intervals.ts and hevy-routine-prescription.ts. The caller
// expands the stored workout (expandSteps) and passes the steps in.
import type { ExpandedStep } from "./workout-render.js";

const MI_TO_M = 1609.34;

// A stored interval as returned by GET /activity/{id}/intervals.
// Fields are read defensively — the API returns plain JSON.
export type DetectedInterval = Record<string, unknown>;

export interface LabelSpecEntry {
  start_index: number;
  end_index: number;
  type: "WORK" | "RECOVERY";
  label: string;
  // Set on intervals beyond the plan (trailing time, always recovery).
  extra?: true;
}

export interface StreamSet {
  time: Array<number | null>;
  distance: Array<number | null>;
  watts: Array<number | null>;
}

export type LabelDerivation =
  | {
      status: "ok";
      spec: LabelSpecEntry[];
      planSteps: number;
      extraCount: number;
      warnings: string[];
    }
  | {
      status: "aborted";
      reason: "sparse_streams" | "alignment_mismatch" | "count_mismatch";
      detail: Record<string, unknown>;
    };

export interface DeriveInput {
  // Expanded plan steps (expandSteps: repeats unfolded, {n} labels
  // resolved, types defaulted by normalizeWorkout).
  steps: ExpandedStep[];
  streams: StreamSet;
  // Activity moving_time (seconds), for the coverage gate.
  movingTime?: number | null;
}

// ---------------------------------------------------------------------------
// Field readers
// ---------------------------------------------------------------------------

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

// ---------------------------------------------------------------------------
// Streams
// ---------------------------------------------------------------------------

// Unwrap GET /activity/{id}/streams into the three arrays the labeler
// needs. The endpoint returns an array of {type, data} objects; a keyed
// object is accepted defensively. Nulls are kept (index alignment matters
// — the lookup helpers skip them).
export function extractStreams(data: unknown): StreamSet {
  const byType = new Map<string, unknown[]>();
  if (Array.isArray(data)) {
    for (const s of data) {
      if (
        s !== null &&
        typeof s === "object" &&
        typeof (s as Record<string, unknown>).type === "string" &&
        Array.isArray((s as Record<string, unknown>).data)
      ) {
        byType.set(
          (s as Record<string, unknown>).type as string,
          (s as Record<string, unknown>).data as unknown[],
        );
      }
    }
  } else if (data !== null && typeof data === "object") {
    for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
      if (Array.isArray(v)) byType.set(k, v);
    }
  }
  const samples = (arr: unknown[] | undefined): Array<number | null> =>
    (arr ?? []).map((v) => (typeof v === "number" && Number.isFinite(v) ? v : null));
  return {
    time: samples(byType.get("time")),
    distance: samples(byType.get("distance")),
    watts: samples(byType.get("watts")),
  };
}

// ---------------------------------------------------------------------------
// Plan steps: expand + derive (type, label)
// ---------------------------------------------------------------------------

interface PlanStep {
  section: string;
  type: "work" | "recovery";
  label: string;
  // Exactly one of these is set (schema guarantees one of
  // distance/duration per step).
  lengthMeters: number | null;
  lengthSeconds: number | null;
}

function stepLengthMeters(step: {
  distance?: { mi?: number; km?: number; m?: number };
}): number | null {
  const d = step.distance;
  if (!d) return null;
  if (d.mi !== undefined) return d.mi * MI_TO_M;
  if (d.km !== undefined) return d.km * 1000;
  if (d.m !== undefined) return d.m;
  return null;
}

function stepLengthSeconds(step: {
  duration?: { minutes?: number; seconds?: number; hours?: number };
}): number | null {
  const d = step.duration;
  if (!d) return null;
  if (d.minutes !== undefined) return d.minutes * 60;
  if (d.seconds !== undefined) return d.seconds;
  if (d.hours !== undefined) return d.hours * 3600;
  return null;
}

// Derive each expanded step's (type, label). Label rules: an explicit
// step label wins; otherwise Warmup/Cooldown sections label themselves,
// stride sections get Stride N / Easy, threshold/rep/interval sections
// get Rep N / Rest N, and anything else falls back to the section name —
// for work and recovery alike. (A recovery step used to fall back to a
// hardcoded "Easy", which reproduced the old all-easy session label on
// plans like a single Aerobic recovery step; the plan's section is the
// label.)
function derivePlanSteps(expanded: ExpandedStep[]): PlanStep[] {
  let repN = 0;
  let strideN = 0;
  let restN = 0;
  return expanded.map((es) => {
    const step = es.step;
    const type = step.type === "recovery" ? "recovery" : "work";
    const sectionLower = es.section.toLowerCase();
    let label: string;
    if (step.label !== undefined) {
      label = step.label;
    } else if (sectionLower === "warmup") {
      label = "Warmup";
    } else if (sectionLower === "cooldown") {
      label = "Cooldown";
    } else if (sectionLower.includes("stride")) {
      if (type === "work") {
        strideN += 1;
        label = `Stride ${strideN}`;
      } else {
        label = "Easy";
      }
    } else if (
      sectionLower.includes("threshold") ||
      sectionLower.includes("rep") ||
      sectionLower.includes("interval")
    ) {
      if (type === "work") {
        repN += 1;
        label = `Rep ${repN}`;
      } else {
        restN += 1;
        label = `Rest ${restN}`;
      }
    } else {
      label = es.section;
    }
    return {
      section: es.section,
      type,
      label,
      lengthMeters: stepLengthMeters(step),
      lengthSeconds: stepLengthSeconds(step),
    };
  });
}

// ---------------------------------------------------------------------------
// Windows + stream lookups
// ---------------------------------------------------------------------------

interface PlanWindow {
  start: number;
  // Null when the plan's distance runs past the recorded data (athlete
  // stopped early) — the window is then open-ended.
  end: number | null;
}

// Time (seconds) when the cumulative distance first reaches `meters`;
// null when the activity never reaches it.
function timeAtDistance(
  times: Array<number | null>,
  distances: Array<number | null>,
  meters: number,
): number | null {
  for (let i = 0; i < distances.length; i++) {
    const d = distances[i];
    if (d !== null && d >= meters) {
      const t = times[i];
      return t !== null ? t : i;
    }
  }
  return null;
}

// Cumulative [start, end) windows in activity seconds, one per plan step.
// Distance steps convert through the distance stream; duration steps are
// cumulative seconds. A window whose end cannot be resolved (plan distance
// beyond the recorded data) is open-ended.
function buildWindows(
  steps: PlanStep[],
  streams: StreamSet,
): PlanWindow[] {
  const windows: PlanWindow[] = [];
  let cumSeconds = 0;
  let cumMeters = 0;
  for (const step of steps) {
    const start = cumSeconds;
    if (step.lengthMeters !== null) {
      cumMeters += step.lengthMeters;
      const end = timeAtDistance(streams.time, streams.distance, cumMeters);
      windows.push({ start, end });
      // Keep the duration cursor in sync so a later duration step starts
      // from the right time: the window end is the step's end in seconds.
      if (end !== null) cumSeconds = end;
    } else if (step.lengthSeconds !== null) {
      cumSeconds += step.lengthSeconds;
      windows.push({ start, end: cumSeconds });
    } else {
      // No length at all (should not happen — the schema requires exactly
      // one of distance/duration). Open-ended so the caller can abort
      // cleanly instead of guessing.
      windows.push({ start, end: null });
    }
  }
  return windows;
}

// First stream index whose time is at or past `seconds` (nulls skipped).
// Returns times.length when the stream ends before then — the exclusive
// end index of the activity.
function indexAtTime(
  times: Array<number | null>,
  seconds: number,
): number {
  for (let i = 0; i < times.length; i++) {
    const t = times[i];
    if (t !== null && t >= seconds) return i;
  }
  return times.length;
}

// Mean watts over the half-open index range [startIdx, endIdx); null when
// there are no usable samples.
// ---------------------------------------------------------------------------
// Shared derivation helpers (plan-based + lap-based derivations)
// ---------------------------------------------------------------------------

// Coverage gate: the streams must cover the activity at a sampling fine
// enough to locate the plan windows, and must reach the activity's end.
// 3 s-sampled streams pass; genuinely sparse or truncated streams do not.
// Returns the abort (reason + detail) or null when the streams are usable.
function checkStreamCoverage(input: {
  streams: StreamSet;
  movingTime?: number | null;
  needsDistance: boolean;
}): { reason: "sparse_streams"; detail: Record<string, unknown> } | null {
  const { time, distance } = input.streams;
  const { movingTime, needsDistance } = input;
  if (time.length === 0 || (needsDistance && distance.length === 0)) {
    return {
      reason: "sparse_streams",
      detail: {
        time_samples: time.length,
        distance_samples: distance.length,
        moving_time: movingTime ?? null,
        message: "The activity has no usable time/distance streams.",
      },
    };
  }
  if (movingTime !== null && movingTime !== undefined && movingTime > 0) {
    // Average spacing no coarser than ~10 s, with an absolute floor so
    // short activities are not held to an impossible standard.
    const minSamples = Math.max(60, Math.ceil(movingTime / 10));
    if (time.length < minSamples) {
      return {
        reason: "sparse_streams",
        detail: {
          time_samples: time.length,
          min_samples: minSamples,
          moving_time: movingTime,
          message: "Too few time samples for the moving time — sparse streams.",
        },
      };
    }
    let lastTime: number | null = null;
    for (let i = time.length - 1; i >= 0; i--) {
      if (time[i] !== null) {
        lastTime = time[i];
        break;
      }
    }
    if (lastTime === null || lastTime < movingTime - 10) {
      return {
        reason: "sparse_streams",
        detail: {
          time_samples: time.length,
          last_time_sample: lastTime,
          moving_time: movingTime,
          message: "The time stream does not cover the activity — truncated streams.",
        },
      };
    }
  }
  if (needsDistance && distance.length < 60) {
    return {
      reason: "sparse_streams",
      detail: {
        time_samples: time.length,
        distance_samples: distance.length,
        moving_time: movingTime ?? null,
        message: "Too few distance samples — sparse streams.",
      },
    };
  }
  if (needsDistance && !distance.some((d) => d !== null)) {
    return {
      reason: "sparse_streams",
      detail: {
        time_samples: time.length,
        distance_samples: distance.length,
        moving_time: movingTime ?? null,
        message: "The distance stream has no usable samples.",
      },
    };
  }
  return null;
}

// A raw spec entry before the same-type merge. stepIndex is the plan step
// the entry was matched to (-1 for trailing time past the plan).
interface RawEntry {
  start_index: number;
  end_index: number;
  type: "WORK" | "RECOVERY";
  label: string;
  extra?: true;
  stepIndex: number;
}

// Merge adjacent same-type entries: Intervals merges adjacent
// same-type blocks on write, so the spec must match what the server
// will store. The merged label is the last plan step's label — an extra
// absorbed into a plan step keeps the plan step's label.
function mergeSameType(raw: RawEntry[], warnings: string[]): LabelSpecEntry[] {
  const spec: LabelSpecEntry[] = [];
  for (const e of raw) {
    const prev = spec[spec.length - 1];
    if (prev && prev.type === e.type && prev.end_index === e.start_index) {
      const prevLabel = prev.label;
      const mergedLabel = e.extra ? prevLabel : e.label;
      prev.end_index = e.end_index;
      prev.label = mergedLabel;
      delete prev.extra;
      warnings.push(
        `Steps "${prevLabel}" and "${e.label}" merged into one interval labeled "${mergedLabel}" (same type — Intervals merges adjacent same-type blocks).`,
      );
    } else {
      spec.push({
        start_index: e.start_index,
        end_index: e.end_index,
        type: e.type,
        label: e.label,
        ...(e.extra ? { extra: true as const } : {}),
      });
    }
  }
  return spec;
}

// ---------------------------------------------------------------------------
// Derivation
// ---------------------------------------------------------------------------

export function deriveLabelSpec(input: DeriveInput): LabelDerivation {
  const { steps: expanded, streams, movingTime } = input;
  const steps = derivePlanSteps(expanded);
  if (steps.length === 0) {
    return {
      status: "aborted",
      reason: "alignment_mismatch",
      detail: { plan_steps: 0, message: "The stored workout has no steps." },
    };
  }

  const { time, distance } = streams;
  const needsDistance = steps.some((s) => s.lengthMeters !== null);

  // Coverage gate (replaces the old 1 Hz density rule): the streams must
  // cover the activity at a sampling fine enough to locate the plan
  // windows, and must reach the activity's end. 3 s-sampled streams pass;
  // genuinely sparse or truncated streams do not.
  const coverage = checkStreamCoverage({ streams, movingTime, needsDistance });
  if (coverage) {
    return {
      status: "aborted",
      reason: coverage.reason,
      detail: coverage.detail,
    };
  }

  // Exclusive end index of the activity in stream-index units: the full
  // stream length. The spec must cover the whole stream — the bulk write
  // merges, it does not replace, so any tail the spec leaves uncovered
  // survives as a fragment and the first type flip's re-analysis absorbs
  // it into the last spec entry, shifting its boundary and collapsing
  // the set (Nov 9 As Is / Nov 13 ride, #182).
  const activityEndIndex = time.length;
  // The real activity end for classification: the first index at or past
  // the moving time. Time past the plan is only "extra" up to here — the
  // sample or two past it is the stream's trailing edge, not extra work,
  // so it folds into the last entry instead of becoming a phantom Extra.
  const planEndIndex =
    movingTime !== null && movingTime !== undefined
      ? indexAtTime(time, movingTime)
      : time.length;
  const windows = buildWindows(steps, streams);

  // Truncate at the first window whose end cannot be resolved (the
  // recorded data ends before the plan does). The first step failing
  // means the activity never reached the plan at all — abort.
  const firstUnresolved = windows.findIndex((w) => w.end === null);
  if (firstUnresolved === 0) {
    return {
      status: "aborted",
      reason: "alignment_mismatch",
      detail: {
        message: "The recorded data never reaches the first plan step.",
        plan_steps: steps.length,
      },
    };
  }
  const warnings: string[] = [];
  const included = firstUnresolved === -1 ? steps.length : firstUnresolved + 1;
  if (firstUnresolved !== -1) {
    const remaining = steps.length - included;
    if (firstUnresolved === steps.length - 1) {
      warnings.push(
        `Recorded data ends during "${steps[firstUnresolved].label}" — the final step runs to the end of the activity.`,
      );
    } else {
      warnings.push(
        `Recorded data ends during "${steps[firstUnresolved].label}" — ${remaining} later step${remaining === 1 ? "" : "s"} ${remaining === 1 ? "was" : "were"} not reached.`,
      );
    }
  }

  // One spec entry per included plan step, from the windows. Entries are
  // kept contiguous: each starts where the previous one ended, so a step
  // extended by one sample (below) shifts the next step's start rather
  // than overlapping it.
  const raw: RawEntry[] = [];
  let cursor = 0;
  for (let i = 0; i < included; i++) {
    const w = windows[i];
    const startIdx = Math.max(indexAtTime(time, w.start), cursor);
    let endIdx =
      w.end === null ? activityEndIndex : indexAtTime(time, w.end);
    if (endIdx <= startIdx) {
      // Shorter than the stream sampling (or past the end of the data).
      endIdx = Math.min(startIdx + 1, activityEndIndex);
      if (endIdx <= startIdx) continue; // degenerate tail — drop it
      warnings.push(
        `Step "${steps[i].label}" is shorter than the stream sampling — interval extended by one sample.`,
      );
    }
    raw.push({
      start_index: startIdx,
      end_index: endIdx,
      type: steps[i].type === "work" ? "WORK" : "RECOVERY",
      label: steps[i].label,
      stepIndex: i,
    });
    cursor = endIdx;
  }
  if (raw.length === 0) {
    return {
      status: "aborted",
      reason: "alignment_mismatch",
      detail: {
        message: "No plan step could be resolved to stream indices.",
        plan_steps: steps.length,
      },
    };
  }

  // Trailing time past the plan is always recovery — same rule as the
  // lap derivation. If the last included entry is recovery, the extra
  // time merges into it; otherwise it becomes one new recovery
  // interval. No extra when the plan was truncated — the last entry
  // already extends to the activity end. The extra region runs only to
  // the moving time; the trailing sample or two past it folds into the
  // last entry below.
  let extraCount = 0;
  const lastEnd = raw[raw.length - 1].end_index;
  if (firstUnresolved === -1 && lastEnd < planEndIndex) {
    const last = raw[raw.length - 1];
    if (last.type === "RECOVERY") {
      last.end_index = planEndIndex;
      warnings.push(
        `Time past the plan merged into the final recovery interval "${last.label}".`,
      );
    } else {
      raw.push({
        start_index: lastEnd,
        end_index: planEndIndex,
        type: "RECOVERY",
        label: "Recovery",
        extra: true,
        stepIndex: -1,
      });
      warnings.push("Time past the plan labeled as a recovery interval.");
      extraCount = 1;
    }
  }

  // The last entry extends to the full stream length so the spec covers
  // every sample (see activityEndIndex above). In the truncated case it
  // already does; here the plan's last entry / the extra absorbs the
  // trailing sample or two past the moving time.
  raw[raw.length - 1].end_index = activityEndIndex;

  // Merge adjacent same-type entries: Intervals merges adjacent
  // same-type blocks on write, so the spec must match what the server
  // will store. The merged label is the last plan step's label — an extra
  // absorbed into a plan step keeps the plan step's label.
  const spec = mergeSameType(raw, warnings);

  return {
    status: "ok",
    spec,
    planSteps: steps.length,
    extraCount,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Lap-respecting derivation (issue #163 follow-up, Nov 15, 2026)
//
// Same inputs as deriveLabelSpec, plus the activity's detected intervals —
// the watch's laps (when "Use Laps" is on for the sport, Intervals segments
// the activity at the lap presses). The watch's intervals are the structure:
// the tool only sets each one's (type, label) from the plan, matched by
// order — the watch runs the structured workout, so the Nth lap is the Nth
// plan step. A lap press that ends a step early is therefore honored: the
// labeled interval ends where the watch's lap ended, not where the plan
// said it would. The plan's prescribed times are not used for matching.
//
// Trailing laps past the plan are always recovery: if the last plan-matched
// interval is recovery, they merge into it; otherwise they become one new
// recovery interval. (The Coros trailing seconds after the watch stops are
// the common case — a few seconds past the plan, merged into a final
// recovery interval or kept as their own recovery interval when the last
// plan step was work.)
// ---------------------------------------------------------------------------

// Normalize detected laps into a non-overlapping sequence. Devices emit
// nested/overlapping laps (auto-lap + manual lap, structured steps +
// auto-lap, pause/resume artifacts) and Intervals rejects any spec with
// overlapping intervals (422 "Intervals may not overlap") — Dec 14, 2026
// prod: laps (0, 149) and (137, 143) re-failed on every ACTIVITY_UPDATED
// because the labeled tag only sets on success. Walk sorted laps keeping
// a non-overlapping sequence: drop a lap fully contained in the previous
// kept one; clip a lap that starts before the previous kept one ends
// (trim its start; drop it if that leaves it degenerate). The normal
// non-overlapping sequence passes through unchanged.
export function sanitizeLaps(
  laps: Array<{ start: number; end: number }>,
  warnings: string[],
): Array<{ start: number; end: number }> {
  const kept: Array<{ start: number; end: number }> = [];
  for (const lap of laps) {
    const prev = kept[kept.length - 1];
    if (!prev || lap.start >= prev.end) {
      kept.push({ ...lap });
      continue;
    }
    if (lap.end <= prev.end) {
      warnings.push(
        `Detected lap (${lap.start}, ${lap.end}) is contained in the previous lap (${prev.start}, ${prev.end}) — dropped.`,
      );
      continue;
    }
    const clipped = { start: prev.end, end: lap.end };
    if (clipped.end <= clipped.start) {
      warnings.push(
        `Detected lap (${lap.start}, ${lap.end}) overlaps the previous lap (${prev.start}, ${prev.end}) entirely — dropped.`,
      );
      continue;
    }
    warnings.push(
      `Detected lap (${lap.start}, ${lap.end}) overlaps the previous lap (${prev.start}, ${prev.end}) — clipped to (${clipped.start}, ${clipped.end}).`,
    );
    kept.push(clipped);
  }
  return kept;
}

// True when a spec is a non-overlapping sequence (sorted by start, each
// entry starting at or after the previous entry's end). Pre-write guard:
// Intervals 422s overlapping intervals, so a spec that fails this must
// abort cleanly instead of sending a doomed write.
export function specOverlaps(spec: LabelSpecEntry[]): boolean {
  for (let i = 1; i < spec.length; i++) {
    if (spec[i].start_index < spec[i - 1].end_index) return true;
  }
  return false;
}

export interface LapDeriveInput extends DeriveInput {
  // The activity's detected intervals (the watch's laps). The plan
  // supplies only (type, label) per interval.
  detected: DetectedInterval[];
}

export function deriveLapLabelSpec(input: LapDeriveInput): LabelDerivation {
  const { steps: expanded, streams, movingTime, detected } = input;
  const steps = derivePlanSteps(expanded);
  if (steps.length === 0) {
    return {
      status: "aborted",
      reason: "alignment_mismatch",
      detail: { plan_steps: 0, message: "The stored workout has no steps." },
    };
  }

  const { time } = streams;
  // The lap derivation matches by order, not by time — it needs only the
  // time stream (to cover the full stream). The distance stream is not
  // used, so a sparse distance stream must not abort it.
  if (time.length === 0) {
    return {
      status: "aborted",
      reason: "sparse_streams",
      detail: {
        time_samples: 0,
        moving_time: movingTime ?? null,
        message: "The activity has no usable time stream.",
      },
    };
  }

  const activityEndIndex = time.length;

  // Sanitize the detected intervals: numeric bounds, non-degenerate,
  // sorted by start, non-overlapping (contained laps dropped, partial
  // overlaps clipped — see sanitizeLaps). The [0-0] artifact the server
  // sometimes stores is dropped, not matched.
  const warnings: string[] = [];
  const sortedDetected = detected
    .map((iv) => ({
      start: num(iv.start_index),
      end: num(iv.end_index),
      distance: num(iv.distance),
      movingTime: num(iv.moving_time),
    }))
    .filter(
      (iv): iv is { start: number; end: number; distance: number | null; movingTime: number | null } =>
        iv.start !== null && iv.end !== null && iv.end > iv.start,
    )
    .sort((a, b) => a.start - b.start);
  // Drop trailing artifact intervals before the count gate: when the
  // final interval ends at stream length−1, Intervals appends a stray
  // ~1s RECOVERY with no distance (Dec 15, 2026: a 10mi single-step run
  // + 184m overshoot read as 3 detected vs 1 plan step and tripped the
  // ±1 gate). A ≤2s, zero-distance tail is never a real lap. Only the
  // tail — a short interval mid-activity is the athlete's business.
  while (sortedDetected.length > 1) {
    const last = sortedDetected[sortedDetected.length - 1];
    const seconds = last.movingTime ?? last.end - last.start;
    if (seconds > 2 || (last.distance !== null && last.distance > 0)) break;
    warnings.push(
      `Trailing artifact interval (${last.start}, ${last.end}, ${seconds}s, no distance) dropped.`,
    );
    sortedDetected.pop();
  }
  const laps = sanitizeLaps(
    sortedDetected.map(({ start, end }) => ({ start, end })),
    warnings,
  );
  if (laps.length === 0) {
    return {
      status: "aborted",
      reason: "alignment_mismatch",
      detail: {
        message: "The activity has no usable detected intervals (laps) to label.",
        plan_steps: steps.length,
      },
    };
  }

  // Count gate (Jae, Dec 15, 2026): ordinal lap→step matching is only
  // trustworthy when the counts align. A mismatch beyond ±1 (auto-lap
  // overlays, extra/missing lap presses) means labels would land on the
  // wrong intervals — abort cleanly instead of writing wrong labels.
  // ±1 absorbs the common cases: one trailing lap past the plan, or the
  // final step not reached. Compared post-sanitize — contained-lap drops
  // move the count toward the plan, and the sanitized sequence is what
  // would be labeled. No marker is set on abort: if the athlete edits
  // laps, a later ACTIVITY_UPDATED re-runs and may now match.
  if (Math.abs(laps.length - steps.length) > 1) {
    return {
      status: "aborted",
      reason: "count_mismatch",
      detail: {
        message:
          `The activity has ${laps.length} detected intervals for ` +
          `${steps.length} plan steps — outside the ±1 tolerance, so ` +
          `ordinal lap-to-step matching is not trustworthy. Not labeled.`,
        plan_steps: steps.length,
        detected_intervals: laps.length,
        raw_detected_intervals: detected.length,
        tolerance: 1,
        warnings,
      },
    };
  }

  if (laps.length < steps.length) {
    const missing = steps.length - laps.length;
    warnings.push(
      `The activity has ${laps.length} lap${laps.length === 1 ? "" : "s"} for ${steps.length} plan steps — the last ${missing} plan step${missing === 1 ? "" : "s"} ${missing === 1 ? "was" : "were"} not reached.`,
    );
  }

  // Match by order: the watch runs the structured workout, so the Nth lap
  // is the Nth plan step — a lap press ends the current step early and
  // advances to the next, which is exactly the case this derivation
  // exists for. Laps past the last plan step are trailing.
  const raw: Array<RawEntry & { trailing: boolean }> = [];
  for (let i = 0; i < laps.length; i++) {
    const lap = laps[i];
    if (i >= steps.length) {
      raw.push({
        start_index: lap.start,
        end_index: lap.end,
        type: "RECOVERY",
        label: "Recovery",
        extra: true,
        stepIndex: -1,
        trailing: true,
      });
    } else {
      raw.push({
        start_index: lap.start,
        end_index: lap.end,
        type: steps[i].type === "work" ? "WORK" : "RECOVERY",
        label: steps[i].label,
        stepIndex: i,
        trailing: false,
      });
    }
  }

  // Trailing laps past the plan end are always recovery. If the last
  // plan-matched interval is recovery, they merge into it; otherwise they
  // become one new recovery interval. (If every lap is trailing the plan
  // does not describe this activity at all — abort.)
  const trailing = raw.filter((e) => e.trailing);
  const planned = raw.filter((e) => !e.trailing);
  if (planned.length === 0) {
    return {
      status: "aborted",
      reason: "alignment_mismatch",
      detail: {
        message: "No lap overlaps the plan — the activity does not follow the planned workout.",
        plan_steps: steps.length,
        laps: laps.length,
      },
    };
  }
  let extraCount = 0;
  if (trailing.length > 0) {
    const lastPlanned = planned[planned.length - 1];
    const trailingEnd = trailing[trailing.length - 1].end_index;
    if (lastPlanned.type === "RECOVERY") {
      lastPlanned.end_index = trailingEnd;
      warnings.push(
        `Time past the plan merged into the final recovery interval "${lastPlanned.label}".`,
      );
    } else {
      planned.push({
        start_index: trailing[0].start_index,
        end_index: trailingEnd,
        type: "RECOVERY",
        label: "Recovery",
        extra: true,
        stepIndex: -1,
        trailing: true,
      });
      extraCount = 1;
      warnings.push(
        "Time past the plan labeled as a recovery interval.",
      );
    }
  }
  const merged = planned as RawEntry[];

  // The last entry extends to the full stream length so the spec covers
  // every sample — the trailing sample or two past the moving time folds
  // into it instead of surviving as a fragment.
  merged[merged.length - 1].end_index = activityEndIndex;

  // Merge adjacent same-type entries (same rule as the plan-based
  // derivation — the server merges them on write). A lap split inside one
  // plan step therefore folds back into that step's interval.
  const spec = mergeSameType(merged, warnings);

  return {
    status: "ok",
    spec,
    planSteps: steps.length,
    extraCount,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Verification / idempotency
// ---------------------------------------------------------------------------

export interface SpecVerification {
  matched: boolean;
  mismatches: Array<{
    start_index: number;
    end_index: number;
    expected: { type: string; label: string };
    actual: { type: string | null; label: string | null } | null;
  }>;
}

// Compare a fetched interval list against a spec, by position. Used both
// for the idempotency check (skip when the spec already holds) and for
// post-write verification.
export function verifySpec(
  current: DetectedInterval[],
  spec: LabelSpecEntry[],
): SpecVerification {
  const mismatches: SpecVerification["mismatches"] = [];
  for (const entry of spec) {
    const found = current.find(
      (iv) =>
        num(iv.start_index) === entry.start_index &&
        num(iv.end_index) === entry.end_index,
    );
    if (!found) {
      mismatches.push({
        start_index: entry.start_index,
        end_index: entry.end_index,
        expected: { type: entry.type, label: entry.label },
        actual: null,
      });
      continue;
    }
    const actualType = str(found.type);
    const actualLabel = str(found.label);
    if (actualType !== entry.type || actualLabel !== entry.label) {
      mismatches.push({
        start_index: entry.start_index,
        end_index: entry.end_index,
        expected: { type: entry.type, label: entry.label },
        actual: { type: actualType, label: actualLabel },
      });
    }
  }
  return { matched: mismatches.length === 0, mismatches };
}

// True when the spec already holds on the current intervals — the tool
// then skips the write (no-op).
export function isAlreadyLabeled(
  current: DetectedInterval[],
  spec: LabelSpecEntry[],
): boolean {
  return verifySpec(current, spec).matched;
}
