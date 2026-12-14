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

// Folder objects embed their contents: `children` (nested folders /
// plan weeks) and, on plans, full workout objects. One user's folders
// serialized to 32 MB and reset the DO isolate three times in 50s
// (Dec 13, 2026) — the count cap does not bound bytes when a handful
// of plan folders carry their whole contents. Slimming replaces the
// embedded arrays with counts; scalar metadata (id, name, type,
// num_workouts, ...) is preserved. Assistants that need the contents
// use intervals_list_library_workouts with folder_id, or opt in with
// include_children.
const EMBEDDED_FOLDER_ARRAYS = ["children", "workouts"] as const;

export function slimFolder(folder: unknown): unknown {
  if (folder === null || typeof folder !== "object" || Array.isArray(folder)) {
    return folder;
  }
  const out: Record<string, unknown> = {
    ...(folder as Record<string, unknown>),
  };
  for (const key of EMBEDDED_FOLDER_ARRAYS) {
    const value = out[key];
    if (Array.isArray(value)) {
      out[`${key}_count`] = value.length;
      delete out[key];
    }
  }
  return out;
}

export function slimFolders(folders: unknown): unknown {
  if (!Array.isArray(folders)) return folders;
  return folders.map(slimFolder);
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

// Byte budget for one list_library_workouts response. The count cap
// alone allowed 2.6–3.0 MB responses (100 workouts × ~27 KB of
// descriptions/workout_doc, Dec 13, 2026 incident). ~1 MB serialized
// keeps the response path's ~7–9× peak comfortably inside the isolate.
export const LIBRARY_BYTE_BUDGET = 1_000_000;

// Count cap + byte budget for intervals_list_library_workouts. When the
// page fits the budget, returns the plain array exactly as
// applyLibraryCap did. When bytes truncate the page, returns a wrapper
// {workouts, truncated, returned, total, next_offset, note} so the
// assistant can continue paging instead of silently losing the tail.
// A single workout larger than the budget is still returned — never
// zero items when matches exist.
export function pageLibraryWorkouts(
  items: unknown,
  opts: { limit?: number; offset?: number; folderId?: number } = {},
  byteBudget: number = LIBRARY_BYTE_BUDGET,
): unknown {
  if (!Array.isArray(items)) return items;
  let list = items as Array<Record<string, unknown>>;
  if (opts.folderId !== undefined) {
    list = list.filter((w) => w.folder_id === opts.folderId);
  }
  const total = list.length;
  const start = clampOffset(opts.offset);
  const page = list.slice(start, start + clampLimit(opts.limit));

  let bytes = 2; // "[]"
  let count = 0;
  for (const item of page) {
    const size = JSON.stringify(item)?.length ?? 4;
    if (count > 0 && bytes + size + 1 > byteBudget) break;
    bytes += size + 1;
    count++;
  }
  if (count >= page.length) return page;

  const nextOffset = start + count;
  return {
    workouts: page.slice(0, count),
    truncated: true,
    returned: count,
    total,
    next_offset: nextOffset,
    note:
      `Response truncated to ${count} of ${total} matching workouts ` +
      `to stay under the ~1 MB size budget. Continue with ` +
      `offset=${nextOffset}, or narrow with folder_id.`,
  };
}
