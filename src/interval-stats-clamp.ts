// Intervals rejects interval-stats ranges whose end_index runs past
// the end of the activity stream instead of clamping:
//   422 {"status":422,"error":"end_index past end of activity: 1680 > 1676"}
// Assistants routinely overshoot by a few samples when they round a
// segment boundary up, so the tool retries once with the end_index
// Intervals names in the error. Pure parser, no imports, so it stays
// unit-testable under node --test.

// Returns the clamped end_index from the 422 body, or null when the
// body is not this error. The caller decides whether the clamp is
// usable (it must still be past start_index).
export function clampedEndIndexFromError(body: string): number | null {
  const m = /end_index past end of activity:\s*\d+\s*>\s*(\d+)/.exec(body);
  if (!m) return null;
  const end = Number(m[1]);
  return Number.isSafeInteger(end) && end >= 0 ? end : null;
}
