// Date/datetime normalization for Intervals API calls (Dec 7, 2026).
//
// Intervals parses naive local datetimes only: a `Z` suffix or a numeric
// offset (`+05:30`, `-04:00`) 422s — "Invalid oldest: Text
// '2026-12-07T00:00:00 05:30' could not be parsed, unparsed text found at
// index 19". (The `+` also arrives as a space when the query string is
// built by raw interpolation instead of URLSearchParams, so call sites use
// URLSearchParams too.) Agents keep passing full ISO datetimes anyway, so
// every date param sent to Intervals goes through
// `normalizeIntervalsDateTime` first.
//
// Semantics: an offset/Z suffix is stripped and the wall time is kept, i.e.
// the value is read as local time in the athlete's timezone. That is exact
// when the offset IS the athlete's timezone (the observed +05:30 calls from
// an athlete in Asia/Kolkata). A `Z` input shifts the window by the
// timezone offset — a tz-aware conversion would need a GET /athlete/0 per
// call, deliberately not done here; agents passing Z should prefer the
// offset form, and the describe says so.
//
// The normalizer never throws and never invents a value: anything it does
// not recognize passes through unchanged and Intervals reports its own
// error.

const BARE_DATE = /^\d{4}-\d{2}-\d{2}$/;

// YYYY-MM-DD[T ]HH:MM[:SS][.frac][Z|±HH[:MM]|±HHMM|±HH] — seconds optional,
// fractional seconds dropped, suffix stripped.
const DATE_TIME =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::(\d{2}))?(\.\d+)?([Zz]|[+-]\d{2}(?::?\d{2})?)?$/;

export function normalizeIntervalsDateTime(value: string): string {
  if (BARE_DATE.test(value)) return value;
  const m = DATE_TIME.exec(value);
  if (!m) return value;
  const seconds = m[3] ?? "00";
  return `${m[1]}T${m[2]}:${seconds}`;
}

// Date-only variant for endpoints that take a yyyy-mm-dd (e.g. the
// wellness list — Intervals 422s a datetime there with "expected
// yyyy-mm-dd"). A datetime input is truncated to its date; anything else
// passes through unchanged, as above.
export function normalizeIntervalsDate(value: string): string {
  return normalizeIntervalsDateTime(value).slice(0, 10);
}
