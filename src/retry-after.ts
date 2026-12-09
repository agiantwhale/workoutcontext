// Retry-After parsing for the Intervals client's single 429 retry
// (Intervals API Terms 9.2, effective Dec 31, 2026). Pure module:
// no imports, unit-tested directly.

export const RETRY_AFTER_DEFAULT_MS = 1000;
export const RETRY_AFTER_MAX_MS = 10_000;

/**
 * Milliseconds to wait before retrying a 429, from its Retry-After
 * header. Accepts the delta-seconds ("2") and HTTP-date forms;
 * anything missing or unparseable falls back to the default. The
 * wait is capped so a tool call never hangs on a long
 * server-mandated delay — if the cap cuts the wait short, the retry
 * may 429 again and the error surfaces as before.
 */
export function retryAfterMs(
  header: string | null,
  nowMs: number = Date.now(),
): number {
  if (header) {
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) {
      return clamp(Number(trimmed) * 1000);
    }
    // All three HTTP-date forms end in GMT; requiring it keeps
    // Date.parse from accepting junk like "-5" as a past date.
    if (/GMT$/i.test(trimmed)) {
      const dateMs = Date.parse(trimmed);
      if (!Number.isNaN(dateMs)) {
        return clamp(dateMs - nowMs);
      }
    }
  }
  return RETRY_AFTER_DEFAULT_MS;
}

function clamp(ms: number): number {
  return Math.min(Math.max(ms, 0), RETRY_AFTER_MAX_MS);
}
