// Formatted companion fields beside raw numeric values (official
// Intervals MCP investigation, Dec 13, 2026, improvement #4).
// Additive only: raw fields are never renamed or removed, companions
// carry explicit units so an assistant can quote them without
// converting (and without misreading m/s as pace). Pure module:
// no imports, unit-tested directly.

const M_PER_MILE = 1609.344;
const KG_PER_LB = 0.45359237;

function num(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** Seconds -> "1:30:33" or "45:12". Null for missing/negative. */
export function formatDuration(seconds: unknown): string | null {
  const s = num(seconds);
  if (s === null || s < 0) return null;
  const total = Math.round(s);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  const mm = h > 0 ? String(m).padStart(2, "0") : String(m);
  return `${h > 0 ? `${h}:` : ""}${mm}:${String(sec).padStart(2, "0")}`;
}

/** Metres -> "9.79 mi (15.76 km)". */
export function formatDistance(metres: unknown): string | null {
  const m = num(metres);
  if (m === null || m < 0) return null;
  return `${(m / M_PER_MILE).toFixed(2)} mi (${(m / 1000).toFixed(2)} km)`;
}

function paceFor(metres: number, speedMs: number): string {
  const total = Math.round(metres / speedMs);
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

/** Speed m/s -> pace "9:17 /mi (5:46 /km)". Null when not moving. */
export function formatPace(speedMs: unknown): string | null {
  const v = num(speedMs);
  if (v === null || v <= 0) return null;
  return `${paceFor(M_PER_MILE, v)} /mi (${paceFor(1000, v)} /km)`;
}

/** Swim speed m/s -> pace "2:00 /100m". */
export function formatSwimPace(speedMs: unknown): string | null {
  const v = num(speedMs);
  if (v === null || v <= 0) return null;
  return `${paceFor(100, v)} /100m`;
}

/** Kilograms -> "61.2 kg (135.0 lb)". */
export function formatWeightKg(kg: unknown): string | null {
  const w = num(kg);
  if (w === null || w <= 0) return null;
  return `${w.toFixed(1)} kg (${(w / KG_PER_LB).toFixed(1)} lb)`;
}

type Row = Record<string, unknown>;

function isRow(v: unknown): v is Row {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

const PACE_TYPES = new Set(["Run", "VirtualRun", "TrailRun", "Walk", "Hike"]);

/** Add *_text companions to one activity record (in place, returned). */
export function addActivityFormatted<T>(activity: T): T {
  if (!isRow(activity)) return activity;
  const row: Row = activity;
  const distance = formatDistance(row.distance);
  if (distance) row.distance_text = distance;
  const moving = formatDuration(row.moving_time);
  if (moving) row.moving_time_text = moving;
  const elapsed = formatDuration(row.elapsed_time);
  if (elapsed) row.elapsed_time_text = elapsed;
  if (typeof row.type === "string" && PACE_TYPES.has(row.type)) {
    const pace = formatPace(row.average_speed);
    if (pace) row.average_pace_text = pace;
  }
  return activity;
}

/** Apply addActivityFormatted to a list or single activity payload. */
export function addActivitiesFormatted<T>(data: T): T {
  if (Array.isArray(data)) {
    for (const row of data) addActivityFormatted(row);
  } else {
    addActivityFormatted(data);
  }
  return data;
}

/** Add weight_text / sleep_text to wellness rows (list or single). */
export function addWellnessFormatted<T>(data: T): T {
  const rows = Array.isArray(data) ? data : [data];
  for (const row of rows) {
    if (!isRow(row)) continue;
    const weight = formatWeightKg(row.weight);
    if (weight) row.weight_text = weight;
    const sleep = formatDuration(row.sleepSecs);
    if (sleep) row.sleep_text = sleep;
  }
  return data;
}

/**
 * Add weight_text and per-sport threshold_pace_text to an athlete
 * profile. threshold_pace is m/s; swim settings get /100m.
 */
export function addAthleteFormatted<T>(data: T): T {
  if (!isRow(data)) return data;
  const row: Row = data;
  const weight = formatWeightKg(row.weight);
  if (weight) row.weight_text = weight;
  if (Array.isArray(row.sportSettings)) {
    for (const entry of row.sportSettings) {
      if (!isRow(entry)) continue;
      const types = Array.isArray(entry.types) ? entry.types : [];
      const swim = types.some(
        (t) => typeof t === "string" && t.includes("Swim"),
      );
      const pace = swim
        ? formatSwimPace(entry.threshold_pace)
        : formatPace(entry.threshold_pace);
      if (pace) entry.threshold_pace_text = pace;
    }
  }
  return data;
}
