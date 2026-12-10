// Coaching-file compatibility (Dec 9, 2026): the official Intervals MCP
// Connector keeps an athlete's standing rules as notes in a library
// folder named "Coaching file" (Sport = Note, name = topic, description
// = rules text). Reading and writing the same folder makes the two
// servers interoperate — rules saved through either are read by both.
// Pure module with no imports, so it is unit-testable under node --test
// (see test/coaching-file.test.ts). The MCP handlers in src/intervals.ts
// do the fetching; everything about matching and shaping lives here.
//
// Convention source: intervals.icu/connector/coaching-rules/ (updated
// Nov 30, 2026). Limits mirror the official read: up to 10 notes,
// 6,000 chars per note, 30,000 chars total; notes past the limits
// surface as name + first line only. Only the athlete's OWN folder is
// read — a shared folder named "Coaching file" is ignored, so nobody
// else can inject instructions into the assistant.

export const COACHING_FOLDER_NAME = "Coaching file";
export const COACHING_MAX_NOTES = 10;
export const COACHING_MAX_NOTE_CHARS = 6000;
export const COACHING_MAX_TOTAL_CHARS = 30000;
const FIRST_LINE_MAX_CHARS = 200;

export interface CoachingFolder {
  id: number;
  name: string;
  athlete_id: string;
}

export interface CoachingNote {
  id: number | null;
  name: string;
  text: string;
  truncated: boolean;
}

export interface CoachingOverflowNote {
  id: number | null;
  name: string;
  first_line: string;
}

export interface CoachingFileShape {
  notes: CoachingNote[];
  overflow: CoachingOverflowNote[];
  note_count: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Find the athlete's own "Coaching file" folder in a folders list.
 * Exact name match (the convention is the exact string), owned by the
 * target athlete, and a plain FOLDER — a training plan that happens to
 * share the name is not a coaching file.
 */
export function findCoachingFolder(
  folders: unknown,
  athleteId: string,
): CoachingFolder | null {
  if (!Array.isArray(folders)) return null;
  for (const folder of folders) {
    if (!isRecord(folder)) continue;
    if (folder.name !== COACHING_FOLDER_NAME) continue;
    if (folder.athlete_id !== athleteId) continue;
    if (folder.type !== undefined && folder.type !== null && folder.type !== "FOLDER") {
      continue;
    }
    if (typeof folder.id !== "number") continue;
    return { id: folder.id, name: COACHING_FOLDER_NAME, athlete_id: athleteId };
  }
  return null;
}

interface FolderItem {
  id: number | null;
  name: string;
  text: string;
}

function folderItems(workouts: unknown, folderId: number): FolderItem[] {
  if (!Array.isArray(workouts)) return [];
  const items: FolderItem[] = [];
  for (const workout of workouts) {
    if (!isRecord(workout)) continue;
    if (workout.folder_id !== folderId) continue;
    items.push({
      id: typeof workout.id === "number" ? workout.id : null,
      name: typeof workout.name === "string" ? workout.name : "",
      text: typeof workout.description === "string" ? workout.description : "",
    });
  }
  // Numeric-aware sort so "2 Rules" precedes "10 Races" — the numeric
  // name prefix is the convention's ordering mechanism.
  items.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  return items;
}

function firstLine(text: string): string {
  const line = text.split("\n", 1)[0].trim();
  return line.length > FIRST_LINE_MAX_CHARS
    ? line.slice(0, FIRST_LINE_MAX_CHARS)
    : line;
}

/**
 * Shape a library-workouts list into the coaching-file read: the notes
 * in the folder, in name order, with the official limits applied.
 * Notes past the note-count or total-char budget come back as overflow
 * (name + first line) so the assistant knows they exist.
 */
export function shapeCoachingFile(
  workouts: unknown,
  folderId: number,
): CoachingFileShape {
  const items = folderItems(workouts, folderId);
  const notes: CoachingNote[] = [];
  const overflow: CoachingOverflowNote[] = [];
  let budget = COACHING_MAX_TOTAL_CHARS;
  for (const item of items) {
    if (notes.length >= COACHING_MAX_NOTES || budget <= 0) {
      overflow.push({ id: item.id, name: item.name, first_line: firstLine(item.text) });
      continue;
    }
    const cap = Math.min(COACHING_MAX_NOTE_CHARS, budget);
    const truncated = item.text.length > cap;
    const text = truncated ? item.text.slice(0, cap) : item.text;
    budget -= text.length;
    notes.push({ id: item.id, name: item.name, text, truncated });
  }
  return { notes, overflow, note_count: items.length };
}

/**
 * Find the existing note a save would replace: exact name match within
 * the coaching folder. Returns its id and current text, or null when
 * the save creates a new note.
 */
export function findCoachingNote(
  workouts: unknown,
  folderId: number,
  name: string,
): { id: number; text: string } | null {
  for (const item of folderItems(workouts, folderId)) {
    if (item.name === name && item.id !== null) {
      return { id: item.id, text: item.text };
    }
  }
  return null;
}
