// Intervals structured workout -> Stryd workout mapping (Jan 1, 2027).
//
// Pure module (zod only) so it unit-tests under node --test. Input is the
// stored workout JSON shape (structural subset, defined locally to avoid
// importing workout-render); output is the endurance_create_workout /
// endurance_update_workout payload for the Stryd MCP server
// (mcp.endurance.stryd.com), verified against the live schema and two
// personal prototypes Jan 1, 2027 (threshold 3x10 track, hill 4x5 8%
// treadmill — both rendered correctly in the Stryd app).
//
// Decisions:
// - Power zones map to %CP intensity_percent with standard bounds
//   (below); Stryd computes target watts from the athlete's CP, so no
//   CP input is needed for zone/pct targets. Absolute watts targets DO
//   need criticalPowerW to convert.
// - HR targets have no Stryd equivalent: explicit unmappable error
//   listing every offending step, never a silent approximation.
// - Pace primary targets map to pace_target; pace pct/zone need
//   thresholdPaceSecPerKm. Secondary pace targets are dropped (only
//   one target reaches execution, same as Intervals watch export).
// - Treadmill steps without explicit incline default to 1% (the
//   prototype convention: warmup/recovery/cooldown at 1%, reps carry
//   their own). Non-treadmill steps without incline send null.
// - Ramp targets approximate as the full min-max range.

import { z } from "zod";

export const STRYD_SURFACES = [
  "treadmill",
  "track",
  "road",
  "trail",
  "grass",
  "sand",
  "snow",
  "gravel",
] as const;
export type StrydSurface = (typeof STRYD_SURFACES)[number];

export const STRYD_WORKOUT_TYPES = [
  "warmup",
  "cooldown",
  "easy",
  "recovery",
  "long",
  "moderate",
  "workout",
  "fartlek",
  "threshold",
  "cruise interval",
  "interval",
  "tempo",
  "hill repeat",
  "stride",
  "progression",
  "pace",
  "run walk",
  "walk",
  "hike",
  "brick",
  "sprint",
  "marathon simulation",
  "race",
  "critical test",
  "time trial",
] as const;
export type StrydWorkoutType = (typeof STRYD_WORKOUT_TYPES)[number];

// %CP bounds per power zone. Z1-Z5/SS per Jae's prescription convention
// (Jan 1, 2027); Z6/Z7 are open-ended in Intervals, capped here at
// plausible execution ranges.
export const STRYD_ZONE_PCT: Record<
  string,
  { min: number; value: number; max: number }
> = {
  "1": { min: 65, value: 72, max: 80 },
  "2": { min: 80, value: 85, max: 90 },
  "3": { min: 90, value: 95, max: 100 },
  "4": { min: 100, value: 100, max: 115 },
  "5": { min: 115, value: 120, max: 130 },
  "6": { min: 130, value: 140, max: 150 },
  "7": { min: 150, value: 165, max: 200 },
  SS: { min: 88, value: 91, max: 94 },
};

// Structural subset of StoredWorkoutJson (src/workout-render.ts).
export interface StrydSourceStep {
  distance?: { mi?: number; km?: number; m?: number };
  duration?: { minutes?: number; seconds?: number; hours?: number };
  target: {
    zone?: number | [number, number] | "SS";
    pct?: number | [number, number];
    pct_of?: "lthr" | "max";
    watts?: number | [number, number];
    pace?: string | [string, string];
    ramp?: {
      from: { pct?: number | [number, number]; pct_of?: "lthr" | "max"; watts?: number | [number, number] };
      to: { pct?: number | [number, number]; pct_of?: "lthr" | "max"; watts?: number | [number, number] };
    };
  };
  type?: "work" | "recovery";
  label?: string;
  incline?: number;
}

export interface StrydSourceWorkout {
  sport: string;
  target_metric: "power" | "hr" | "pace";
  sections: Array<{
    name: string;
    repeat?: number;
    steps: StrydSourceStep[];
  }>;
  meta?: { surface?: string; [key: string]: unknown };
  caption?: string;
}

export interface StrydSegment {
  desc: string;
  duration_type: "time" | "distance";
  duration_time?: { hour: number; minute: number; second: number };
  duration_distance?: number;
  distance_unit_selected?: "meter" | "km" | "mile";
  intensity_type: "percentage" | "pace";
  intensity_percent?: { min: number; value: number; max: number };
  pace_target?: {
    min: number;
    value: number;
    max: number;
    unit: "seconds_per_km" | "seconds_per_mile";
  };
  intensity_class: "warmup" | "cooldown" | "work" | "rest" | "walk";
  incline: number | null;
  flexible: boolean;
}

export interface StrydWorkoutPayload {
  title: string;
  desc: string;
  type: StrydWorkoutType;
  surface: StrydSurface | null;
  blocks: Array<{ repeat: number; segments: StrydSegment[] }>;
}

export interface StrydCreatePayload {
  date: string;
  request_id: string;
  workout: StrydWorkoutPayload;
}

export class StrydMappingError extends Error {
  unmappable: string[];
  constructor(unmappable: string[]) {
    super(
      `Workout cannot map to Stryd: ${unmappable.join("; ")}`,
    );
    this.unmappable = unmappable;
  }
}

function hashString(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const ch = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 =
    Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^
    Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 =
    Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^
    Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (
    (h2 >>> 0).toString(16).padStart(8, "0") +
    (h1 >>> 0).toString(16).padStart(8, "0")
  );
}

export function strydContentHash(payload: StrydWorkoutPayload): string {
  return hashString(JSON.stringify(payload));
}

function clampPct(n: number): number {
  return Math.max(0, Math.min(350, Math.round(n)));
}

function pctRange(
  lo: number,
  hi: number,
  value?: number,
): { min: number; value: number; max: number } {
  const min = clampPct(Math.min(lo, hi));
  const max = clampPct(Math.max(lo, hi));
  return {
    min,
    value: clampPct(value ?? (min + max) / 2),
    max,
  };
}

function parsePace(pace: string): { seconds: number; unit: "seconds_per_km" | "seconds_per_mile" } {
  const m = /^(\d{1,2}):([0-5]\d)\/(mi|km)$/.exec(pace);
  if (!m) throw new Error(`unparseable pace '${pace}'`);
  return {
    seconds: Number(m[1]) * 60 + Number(m[2]),
    unit: m[3] === "mi" ? "seconds_per_mile" : "seconds_per_km",
  };
}

export interface StrydMappingOptions {
  // Required only for absolute watts targets.
  criticalPowerW?: number;
  // Required only for pace pct/zone primary targets.
  thresholdPaceSecPerKm?: number;
}

function intensityClass(
  sectionName: string,
  step: StrydSourceStep,
): StrydSegment["intensity_class"] {
  const name = sectionName.toLowerCase();
  if (name.includes("warm")) return "warmup";
  if (name.includes("cool")) return "cooldown";
  if (step.type === "recovery") return "rest";
  return "work";
}

export function inferStrydType(
  title: string,
  workout: StrydSourceWorkout,
): StrydWorkoutType {
  const t = title.toLowerCase();
  const hasInclineWork = workout.sections.some((s) =>
    s.steps.some((st) => (st.incline ?? 0) >= 4 && st.type !== "recovery"),
  );
  if (hasInclineWork || /\bhill/.test(t)) return "hill repeat";
  if (/threshold/.test(t)) return "threshold";
  if (/tempo/.test(t)) return "tempo";
  if (/fartlek/.test(t)) return "fartlek";
  if (/stride/.test(t)) return "stride";
  if (/progression/.test(t)) return "progression";
  if (/long/.test(t)) return "long";
  if (/recovery|shakeout/.test(t)) return "recovery";
  if (/easy|aerobic|z1|z2/.test(t)) return "easy";
  if (/interval|rep|vo2|track/.test(t)) return "interval";
  if (/race|marathon/.test(t)) return "race";
  return "workout";
}

export function mapWorkoutToStryd(args: {
  workout: StrydSourceWorkout;
  title: string;
  date: string; // YYYY-MM-DD
  eventId: string | number;
  caption?: string;
  // Event's Indoor flag: an indoor run executes on a treadmill in
  // Stryd regardless of meta.surface (which may be absent when the
  // workout was planned in the Intervals UI).
  indoor?: boolean;
  options?: StrydMappingOptions;
}): StrydCreatePayload {
  const { workout, title, date, eventId } = args;
  const opts = args.options ?? {};
  const surface = (
    args.indoor
      ? "treadmill"
      : workout.meta?.surface &&
          (STRYD_SURFACES as readonly string[]).includes(workout.meta.surface)
        ? workout.meta.surface
        : null
  ) as StrydSurface | null;
  const unmappable: string[] = [];

  const blocks = workout.sections.map((section) => ({
    repeat: Math.max(1, Math.min(100, section.repeat ?? 1)),
    segments: section.steps.map((step, stepIndex): StrydSegment => {
      const where = `${section.name} step ${stepIndex + 1}`;
      const desc =
        step.label?.replaceAll("{n}", "").trim() || section.name;
      const incline =
        step.incline ?? (surface === "treadmill" ? 1 : null);

      let duration: Partial<StrydSegment>;
      if (step.duration) {
        const total = Math.round(
          (step.duration.hours ?? 0) * 3600 +
            (step.duration.minutes ?? 0) * 60 +
            (step.duration.seconds ?? 0),
        );
        duration = {
          duration_type: "time",
          duration_time: {
            hour: Math.floor(total / 3600),
            minute: Math.floor((total % 3600) / 60),
            second: total % 60,
          },
        };
      } else if (step.distance) {
        const d = step.distance;
        duration =
          d.mi !== undefined
            ? {
                duration_type: "distance",
                duration_distance: d.mi,
                distance_unit_selected: "mile" as const,
              }
            : d.km !== undefined
              ? {
                  duration_type: "distance",
                  duration_distance: d.km,
                  distance_unit_selected: "km" as const,
                }
              : {
                  duration_type: "distance",
                  duration_distance: d.m as number,
                  distance_unit_selected: "meter" as const,
                };
      } else {
        unmappable.push(`${where}: no duration or distance`);
        duration = {
          duration_type: "time",
          duration_time: { hour: 0, minute: 1, second: 0 },
        };
      }

      let intensity: Partial<StrydSegment> = {};
      const t = step.target;
      if (workout.target_metric === "hr" || t.pct_of !== undefined) {
        unmappable.push(
          `${where}: HR target has no Stryd equivalent`,
        );
        intensity = {
          intensity_type: "percentage",
          intensity_percent: { min: 65, value: 72, max: 80 },
        };
      } else if (t.zone !== undefined) {
        if (workout.target_metric === "pace") {
          // Pace zones without a threshold pace cannot convert.
          if (!opts.thresholdPaceSecPerKm) {
            unmappable.push(
              `${where}: pace zone needs threshold pace to convert`,
            );
            intensity = {
              intensity_type: "percentage",
              intensity_percent: { min: 65, value: 72, max: 80 },
            };
          } else {
            const zone = Array.isArray(t.zone) ? t.zone : [t.zone, t.zone];
            const lo = STRYD_ZONE_PCT[String(zone[0])];
            const hi = STRYD_ZONE_PCT[String(zone[1])];
            // pct is % of threshold speed; pace = threshold / pct.
            const paceAt = (pct: number) =>
              Math.round(opts.thresholdPaceSecPerKm! / (pct / 100));
            intensity = {
              intensity_type: "pace",
              pace_target: {
                min: paceAt(hi.max),
                value: paceAt((lo.value + hi.value) / 2),
                max: paceAt(lo.min),
                unit: "seconds_per_km",
              },
            };
          }
        } else if (Array.isArray(t.zone)) {
          const lo = STRYD_ZONE_PCT[String(t.zone[0])];
          const hi = STRYD_ZONE_PCT[String(t.zone[1])];
          intensity = {
            intensity_type: "percentage",
            intensity_percent: {
              min: lo.min,
              value: Math.round((lo.value + hi.value) / 2),
              max: hi.max,
            },
          };
        } else {
          intensity = {
            intensity_type: "percentage",
            intensity_percent: { ...STRYD_ZONE_PCT[String(t.zone)] },
          };
        }
      } else if (t.pct !== undefined) {
        if (workout.target_metric === "pace") {
          if (!opts.thresholdPaceSecPerKm) {
            unmappable.push(
              `${where}: pace pct needs threshold pace to convert`,
            );
            intensity = {
              intensity_type: "percentage",
              intensity_percent: { min: 65, value: 72, max: 80 },
            };
          } else {
            const [lo, hi] = Array.isArray(t.pct)
              ? t.pct
              : [t.pct, t.pct];
            const paceAt = (pct: number) =>
              Math.round(opts.thresholdPaceSecPerKm! / (pct / 100));
            intensity = {
              intensity_type: "pace",
              pace_target: {
                min: paceAt(hi),
                value: paceAt((lo + hi) / 2),
                max: paceAt(lo),
                unit: "seconds_per_km",
              },
            };
          }
        } else {
          const [lo, hi] = Array.isArray(t.pct) ? t.pct : [t.pct, t.pct];
          intensity = {
            intensity_type: "percentage",
            intensity_percent: pctRange(lo, hi, Array.isArray(t.pct) ? undefined : t.pct),
          };
        }
      } else if (t.watts !== undefined) {
        if (!opts.criticalPowerW) {
          unmappable.push(
            `${where}: watts target needs critical power to convert`,
          );
          intensity = {
            intensity_type: "percentage",
            intensity_percent: { min: 65, value: 72, max: 80 },
          };
        } else {
          const [lo, hi] = Array.isArray(t.watts)
            ? t.watts
            : [t.watts, t.watts];
          const toPct = (w: number) => (w / opts.criticalPowerW!) * 100;
          intensity = {
            intensity_type: "percentage",
            intensity_percent: pctRange(
              toPct(lo),
              toPct(hi),
              Array.isArray(t.watts) ? undefined : toPct(t.watts),
            ),
          };
        }
      } else if (t.pace !== undefined) {
        const paces = Array.isArray(t.pace) ? t.pace : [t.pace, t.pace];
        const a = parsePace(paces[0]);
        const b = parsePace(paces[1]);
        intensity = {
          intensity_type: "pace",
          pace_target: {
            min: Math.min(a.seconds, b.seconds),
            value: Math.round((a.seconds + b.seconds) / 2),
            max: Math.max(a.seconds, b.seconds),
            unit: a.unit,
          },
        };
      } else if (t.ramp !== undefined) {
        const mid = (v: number | [number, number] | undefined) =>
          Array.isArray(v) ? (v[0] + v[1]) / 2 : v;
        const endPct = (e: {
          pct?: number | [number, number];
          watts?: number | [number, number];
        }) =>
          mid(e.pct) ??
          (e.watts !== undefined && opts.criticalPowerW
            ? (mid(e.watts)! / opts.criticalPowerW) * 100
            : undefined);
        const from = endPct(t.ramp.from);
        const to = endPct(t.ramp.to);
        if (from === undefined || to === undefined) {
          unmappable.push(
            `${where}: ramp watts needs critical power to convert`,
          );
          intensity = {
            intensity_type: "percentage",
            intensity_percent: { min: 65, value: 72, max: 80 },
          };
        } else {
          intensity = {
            intensity_type: "percentage",
            intensity_percent: pctRange(from, to),
          };
        }
      } else {
        unmappable.push(`${where}: no target`);
        intensity = {
          intensity_type: "percentage",
          intensity_percent: { min: 65, value: 72, max: 80 },
        };
      }

      return {
        desc,
        ...duration,
        ...intensity,
        intensity_class: intensityClass(section.name, step),
        incline,
        flexible: false,
      } as StrydSegment;
    }),
  }));

  if (unmappable.length > 0) throw new StrydMappingError(unmappable);

  const payload: StrydWorkoutPayload = {
    title,
    desc:
      (args.caption ?? workout.caption ?? "").trim() ||
      "Synced from Intervals.icu by WorkoutContext.",
    type: inferStrydType(title, workout),
    surface,
    blocks,
  };
  return {
    date,
    request_id: `wc-intervals-${eventId}-${strydContentHash(payload)}`,
    workout: payload,
  };
}

// Zod schema for the payload we send (self-check before the MCP call).
export const StrydCreatePayloadSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  request_id: z.string().min(1).max(128),
  workout: z.object({
    title: z.string().min(1),
    desc: z.string().min(1),
    type: z.enum(STRYD_WORKOUT_TYPES),
    surface: z.enum(STRYD_SURFACES).nullable(),
    blocks: z
      .array(
        z.object({
          repeat: z.number().int().min(1).max(100),
          segments: z.array(z.record(z.string(), z.unknown())).min(1),
        }),
      )
      .min(1),
  }),
});
