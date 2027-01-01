// Formatted companion fields beside raw numeric values (official
// Intervals MCP investigation, Dec 13, 2026, improvement #4).
// Additive only: raw fields are never renamed or removed, companions
// carry explicit units so an assistant can quote them without
// converting (and without misreading m/s as pace). Companions render
// in the athlete's chosen units (Dec 13, 2026); when a preference is
// unknown they fall back to the dual-unit form. Pure module: no
// imports, unit-tested directly.

const M_PER_MILE = 1609.344;
const M_PER_100Y = 91.44;
const KG_PER_LB = 0.45359237;

/**
 * The athlete's chosen display units, derived from their Intervals
 * profile. A null field means that preference is unknown and the
 * companion falls back to showing both units.
 */
export interface AthleteUnits {
  distance: "mi" | "km" | null;
  weight: "lb" | "kg" | null;
  /** Run/walk/hike pace denominator. */
  pace: "mi" | "km" | null;
  swimPace: "100m" | "100y" | null;
}

type Row = Record<string, unknown>;

function isRow(v: unknown): v is Row {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function measurementImperial(profile: Row): boolean | null {
  const pref = profile.measurement_preference;
  if (typeof pref !== "string") return null;
  const v = pref.trim().toLowerCase();
  if (v === "feet" || v === "imperial") return true;
  if (v === "metres" || v === "meters" || v === "metric") return false;
  return null;
}

/** Map a sport-settings pace_units value to a pace denominator. */
function paceDenominator(
  paceUnits: unknown,
): { pace: "mi" | "km" } | { swimPace: "100m" | "100y" } | null {
  switch (paceUnits) {
    case "MINS_MILE":
      return { pace: "mi" };
    case "MINS_KM":
      return { pace: "km" };
    case "SECS_100M":
      return { swimPace: "100m" };
    case "SECS_100Y":
      return { swimPace: "100y" };
    default:
      return null;
  }
}

/**
 * Derive display units from an athlete profile payload (the
 * GET /athlete/{id} response). Distance follows
 * measurement_preference ("feet" = imperial); weight follows
 * weight_pref_lb, falling back to measurement_preference; pace
 * follows the Run/Swim sport-settings pace_units, falling back to
 * measurement_preference. Returns null when nothing recognizable is
 * present, so callers keep the dual-unit fallback.
 */
export function unitsFromAthleteProfile(profile: unknown): AthleteUnits | null {
  if (!isRow(profile)) return null;
  const imperial = measurementImperial(profile);
  const units: AthleteUnits = {
    distance: imperial === null ? null : imperial ? "mi" : "km",
    weight:
      profile.weight_pref_lb === true
        ? "lb"
        : profile.weight_pref_lb === false
          ? "kg"
          : imperial === null
            ? null
            : imperial
              ? "lb"
              : "kg",
    pace: imperial === null ? null : imperial ? "mi" : "km",
    swimPace: imperial === null ? null : imperial ? "100y" : "100m",
  };
  if (Array.isArray(profile.sportSettings)) {
    for (const entry of profile.sportSettings) {
      if (!isRow(entry)) continue;
      const denom = paceDenominator(entry.pace_units);
      if (!denom) continue;
      const types = Array.isArray(entry.types) ? entry.types : [];
      const swim = types.some(
        (t) => typeof t === "string" && t.includes("Swim"),
      );
      if (swim && "swimPace" in denom) units.swimPace = denom.swimPace;
      if (!swim && "pace" in denom) units.pace = denom.pace;
    }
  }
  if (
    units.distance === null &&
    units.weight === null &&
    units.pace === null &&
    units.swimPace === null
  ) {
    return null;
  }
  return units;
}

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

/** Metres -> "9.79 mi", "15.76 km", or dual when units unknown. */
export function formatDistance(
  metres: unknown,
  units?: AthleteUnits | null,
): string | null {
  const m = num(metres);
  if (m === null || m < 0) return null;
  const mi = `${(m / M_PER_MILE).toFixed(2)} mi`;
  const km = `${(m / 1000).toFixed(2)} km`;
  if (units?.distance === "mi") return mi;
  if (units?.distance === "km") return km;
  return `${mi} (${km})`;
}

function paceFor(metres: number, speedMs: number): string {
  const total = Math.round(metres / speedMs);
  const m = Math.floor(total / 60);
  const sec = total % 60;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

/** Speed m/s -> pace "9:17 /mi", "5:46 /km", or dual. Null when not moving. */
export function formatPace(
  speedMs: unknown,
  units?: AthleteUnits | null,
): string | null {
  const v = num(speedMs);
  if (v === null || v <= 0) return null;
  const mi = `${paceFor(M_PER_MILE, v)} /mi`;
  const km = `${paceFor(1000, v)} /km`;
  if (units?.pace === "mi") return mi;
  if (units?.pace === "km") return km;
  return `${mi} (${km})`;
}

/** Speed m/s -> "6.47 mph", "10.41 km/h", or dual. Null when not moving. */
export function formatSpeed(
  speedMs: unknown,
  units?: AthleteUnits | null,
): string | null {
  const v = num(speedMs);
  if (v === null || v <= 0) return null;
  const mph = `${((v * 3600) / M_PER_MILE).toFixed(2)} mph`;
  const kmh = `${(v * 3.6).toFixed(2)} km/h`;
  if (units?.pace === "mi") return mph;
  if (units?.pace === "km") return kmh;
  return `${mph} (${kmh})`;
}

/** Swim speed m/s -> pace "2:00 /100m" or "1:50 /100y". */
export function formatSwimPace(
  speedMs: unknown,
  units?: AthleteUnits | null,
): string | null {
  const v = num(speedMs);
  if (v === null || v <= 0) return null;
  if (units?.swimPace === "100y") return `${paceFor(M_PER_100Y, v)} /100y`;
  return `${paceFor(100, v)} /100m`;
}

/** Kilograms -> "134.9 lb", "61.2 kg", or dual when units unknown. */
export function formatWeightKg(
  kg: unknown,
  units?: AthleteUnits | null,
): string | null {
  const w = num(kg);
  if (w === null || w <= 0) return null;
  const kgText = `${w.toFixed(1)} kg`;
  const lbText = `${(w / KG_PER_LB).toFixed(1)} lb`;
  if (units?.weight === "lb") return lbText;
  if (units?.weight === "kg") return kgText;
  return `${kgText} (${lbText})`;
}

const PACE_TYPES = new Set(["Run", "VirtualRun", "TrailRun", "Walk", "Hike"]);

/** Add *_text companions to one activity record (in place, returned). */
export function addActivityFormatted<T>(
  activity: T,
  units?: AthleteUnits | null,
): T {
  if (!isRow(activity)) return activity;
  const row: Row = activity;
  const distance = formatDistance(row.distance, units);
  if (distance) row.distance_text = distance;
  const moving = formatDuration(row.moving_time);
  if (moving) row.moving_time_text = moving;
  const elapsed = formatDuration(row.elapsed_time);
  if (elapsed) row.elapsed_time_text = elapsed;
  if (typeof row.type === "string" && PACE_TYPES.has(row.type)) {
    // Intervals' pace (m/s) matches distance / moving_time; average_speed
    // is a sample mean that includes stopped time, so it can differ. Both
    // get companions: average_pace_text from pace (average_speed only as
    // fallback), average_speed_text from average_speed as a speed.
    const pace =
      formatPace(row.pace, units) ?? formatPace(row.average_speed, units);
    if (pace) row.average_pace_text = pace;
    const speed = formatSpeed(row.average_speed, units);
    if (speed) row.average_speed_text = speed;
  }
  return activity;
}

/** Apply addActivityFormatted to a list or single activity payload. */
export function addActivitiesFormatted<T>(
  data: T,
  units?: AthleteUnits | null,
): T {
  if (Array.isArray(data)) {
    for (const row of data) addActivityFormatted(row, units);
  } else {
    addActivityFormatted(data, units);
  }
  return data;
}

/** Add weight_text / sleep_text to wellness rows (list or single). */
export function addWellnessFormatted<T>(
  data: T,
  units?: AthleteUnits | null,
): T {
  const rows = Array.isArray(data) ? data : [data];
  for (const row of rows) {
    if (!isRow(row)) continue;
    const weight = formatWeightKg(row.weight, units);
    if (weight) row.weight_text = weight;
    const sleep = formatDuration(row.sleepSecs);
    if (sleep) row.sleep_text = sleep;
  }
  return data;
}

/**
 * Add weight_text and per-sport threshold_pace_text to an athlete
 * profile. Units are derived from the profile itself; each sport
 * entry's own pace_units wins for its threshold pace.
 * threshold_pace is m/s; swim settings render per 100m/100y.
 */
export function addAthleteFormatted<T>(data: T): T {
  if (!isRow(data)) return data;
  const row: Row = data;
  const units = unitsFromAthleteProfile(row);
  const weight = formatWeightKg(row.weight, units);
  if (weight) row.weight_text = weight;
  if (Array.isArray(row.sportSettings)) {
    for (const entry of row.sportSettings) {
      if (!isRow(entry)) continue;
      const types = Array.isArray(entry.types) ? entry.types : [];
      const swim = types.some(
        (t) => typeof t === "string" && t.includes("Swim"),
      );
      const denom = paceDenominator(entry.pace_units);
      const entryUnits: AthleteUnits | null =
        units === null && denom === null
          ? null
          : {
              distance: units?.distance ?? null,
              weight: units?.weight ?? null,
              pace:
                denom && "pace" in denom ? denom.pace : (units?.pace ?? null),
              swimPace:
                denom && "swimPace" in denom
                  ? denom.swimPace
                  : (units?.swimPace ?? null),
            };
      const pace = swim
        ? formatSwimPace(entry.threshold_pace, entryUnits)
        : formatPace(entry.threshold_pace, entryUnits);
      if (pace) entry.threshold_pace_text = pace;
    }
  }
  return data;
}
