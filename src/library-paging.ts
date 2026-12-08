// Paging/capping for the library list tools (Dec 8, 2026).
//
// intervals_list_library_workouts used to return the athlete's entire
// library in one call. One user's huge library killed the DO isolate
// (Dec 7 + Nov 27, 2026 memory-limit resets: the response path peaks at
// ~7–9× the payload across parse → deep-copy → stringify → serialize).
// The list is now capped: default 100 items, max 500, with offset paging
// and an optional folder_id filter. The fetch from Intervals is still
// whole-library (that endpoint has no server-side paging) — the cap bounds
// what goes through the response path, which is where the isolate died.

export const LIBRARY_DEFAULT_LIMIT = 100;
export const LIBRARY_MAX_LIMIT = 500;

export function clampLimit(
  limit: number | undefined,
  fallback: number = LIBRARY_DEFAULT_LIMIT,
): number {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(Math.max(Math.trunc(limit), 1), LIBRARY_MAX_LIMIT);
}

export function clampOffset(offset: number | undefined): number {
  if (offset === undefined || !Number.isFinite(offset)) return 0;
  return Math.max(Math.trunc(offset), 0);
}

export function applyLibraryCap(
  items: unknown,
  opts: { limit?: number; offset?: number; folderId?: number } = {},
): unknown {
  if (!Array.isArray(items)) return items;
  let list = items as Array<Record<string, unknown>>;
  if (opts.folderId !== undefined) {
    list = list.filter((w) => w.folder_id === opts.folderId);
  }
  const start = clampOffset(opts.offset);
  return list.slice(start, start + clampLimit(opts.limit));
}
