// Unit tests for coaching-file compatibility (Dec 9, 2026 — interop
// with the official Intervals connector's "Coaching file" folder).
// Run with: npm test   (node --test, type stripping — no build step)
import test from "node:test";
import assert from "node:assert/strict";
import {
  COACHING_MAX_NOTE_CHARS,
  COACHING_MAX_NOTES,
  COACHING_MAX_TOTAL_CHARS,
  findCoachingFolder,
  findCoachingNote,
  shapeCoachingFile,
} from "../src/coaching-file.ts";

const folders = [
  { id: 1, name: "Workouts", athlete_id: "i1", type: "FOLDER" },
  { id: 2, name: "Coaching file", athlete_id: "i2", type: "FOLDER" },
  { id: 3, name: "Coaching file", athlete_id: "i1", type: "PLAN" },
  { id: 4, name: "Coaching file", athlete_id: "i1", type: "FOLDER" },
];

test("findCoachingFolder picks the athlete's own folder, not shared or plan", () => {
  assert.deepEqual(findCoachingFolder(folders, "i1"), {
    id: 4,
    name: "Coaching file",
    athlete_id: "i1",
  });
  assert.equal(findCoachingFolder(folders, "i2")?.id, 2);
  assert.equal(findCoachingFolder(folders, "i3"), null);
  assert.equal(findCoachingFolder(null, "i1"), null);
  assert.equal(findCoachingFolder([{ id: 5, name: "coaching file", athlete_id: "i1", type: "FOLDER" }], "i1"), null);
});

const note = (id: number, name: string, text: string, folderId = 4) => ({
  id,
  name,
  description: text,
  folder_id: folderId,
  type: "Note",
});

test("shapeCoachingFile sorts by numeric name prefix and ignores other folders", () => {
  const shape = shapeCoachingFile(
    [
      note(1, "10 Races", "race rules"),
      note(2, "2 Planning", "planning rules"),
      note(3, "1 Goals", "goal rules"),
      note(4, "1 Other folder", "not a rule", 99),
      { id: 5, name: "no folder", description: "x" },
    ],
    4,
  );
  assert.deepEqual(
    shape.notes.map((n) => n.name),
    ["1 Goals", "2 Planning", "10 Races"],
  );
  assert.equal(shape.note_count, 3);
  assert.equal(shape.overflow.length, 0);
  assert.equal(shape.notes[0].truncated, false);
});

test("shapeCoachingFile caps note count, overflow is name + first line", () => {
  const many = Array.from({ length: COACHING_MAX_NOTES + 2 }, (_, i) =>
    note(i, `${i + 1} Topic`, `first line ${i + 1}\nsecond line`),
  );
  const shape = shapeCoachingFile(many, 4);
  assert.equal(shape.notes.length, COACHING_MAX_NOTES);
  assert.equal(shape.overflow.length, 2);
  assert.equal(shape.overflow[0].first_line, `first line ${COACHING_MAX_NOTES + 1}`);
  assert.equal(shape.note_count, COACHING_MAX_NOTES + 2);
});

test("shapeCoachingFile truncates a long note at the per-note cap", () => {
  const shape = shapeCoachingFile(
    [note(1, "1 Long", "x".repeat(COACHING_MAX_NOTE_CHARS + 500))],
    4,
  );
  assert.equal(shape.notes[0].text.length, COACHING_MAX_NOTE_CHARS);
  assert.equal(shape.notes[0].truncated, true);
});

test("shapeCoachingFile enforces the total budget across notes", () => {
  const chunk = "y".repeat(COACHING_MAX_NOTE_CHARS);
  const notes = Array.from({ length: 8 }, (_, i) => note(i, `${i + 1} T`, chunk));
  const shape = shapeCoachingFile(notes, 4);
  const total = shape.notes.reduce((n, note_) => n + note_.text.length, 0);
  assert.equal(total, COACHING_MAX_TOTAL_CHARS);
  // 5 full notes fit the 30k budget; the rest overflow.
  assert.equal(shape.notes.length, 5);
  assert.equal(shape.overflow.length, 3);
});

test("shapeCoachingFile tolerates missing fields and non-array input", () => {
  assert.deepEqual(shapeCoachingFile(null, 4), {
    notes: [],
    overflow: [],
    note_count: 0,
  });
  const shape = shapeCoachingFile([{ id: 1, folder_id: 4 }], 4);
  assert.deepEqual(shape.notes, [{ id: 1, name: "", text: "", truncated: false }]);
});

test("findCoachingNote matches exact name within the folder only", () => {
  const workouts = [
    note(1, "1 Goals", "old goals"),
    note(2, "1 Goals", "other folder", 99),
  ];
  assert.deepEqual(findCoachingNote(workouts, 4, "1 Goals"), {
    id: 1,
    text: "old goals",
  });
  assert.equal(findCoachingNote(workouts, 4, "2 Planning"), null);
});
