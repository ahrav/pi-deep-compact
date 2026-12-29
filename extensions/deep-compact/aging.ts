/**
 * Notes that get shorter with age. Each note comes with shorter versions that its writer wrote at the same time, so an old
 * note gives way to a newer one with no further request. The versions stay in the compaction that wrote them, and later
 * compactions name a note by its id.
 */
import { VERSIONS } from "./instructions.ts";
import { tidy } from "./join.ts";

/** A note as the details of its compaction keep it. */
export interface Kept {
  /** The number of the compaction in its branch, a dot, and the number of the stretch. */
  id: string;
  /** The time of the first and of the last message of the stretch. */
  from: string;
  to: string;
  /** The note in full, then its shorter versions. */
  levels: readonly string[];
}

/** One part of a summary. `level` counts how often the note stepped down. */
export interface Item {
  text: string;
  level: number;
  note?: Kept;
}

/** What a compaction stores of a part: the notes in it and their level. Null stands for a text that is no note. */
export type Shown = { ids: string[]; level: number } | null;

/** The level of a note that the summary leaves out. */
export const LEFT_OUT = 1 + VERSIONS.length;

/** Parts the shorter versions from an answer. One that the time limit cut has no closing tag and does not count. */
export function takeShorter(answer: string): { text: string; shorter: (string | undefined)[] } {
  let text = answer;
  const shorter = VERSIONS.map(({ tag }) => {
    const match = new RegExp(`^<${tag}>\\n?([\\s\\S]*?)(</${tag}>|(?![\\s\\S]))`, "m").exec(text);
    if (!match) return undefined;
    text = text.slice(0, match.index) + text.slice(match.index + match[0].length);
    return match[2] ? match[1]?.trim() || undefined : undefined;
  });
  return { text: text.trim(), shorter };
}

/** All versions of a note. One that is missing, or longer than the one ahead of it, is cut from that one. */
export function levelsOf(full: string, shorter: readonly (string | undefined)[] = []): string[] {
  const levels = [full];
  for (const [index, { share }] of VERSIONS.entries()) {
    const above = levels.at(-1) ?? "";
    const given = shorter[index];
    levels.push(given && given.length <= above.length ? given : tidy(above, Math.max(200, Math.floor(full.length * share))));
  }
  return levels;
}

/**
 * Steps notes down, the oldest first, until `fits` holds. Every note takes a step ahead of the second step of any, and a
 * note that has no shorter version left is left out, the oldest first again. A part that is no note stays.
 */
export function age(items: readonly Item[], fits: (items: readonly Item[]) => boolean): Item[] {
  const aged = [...items];
  for (let level = 1; level <= LEFT_OUT; level++) {
    for (const [index, item] of aged.entries()) {
      if (fits(aged)) return aged;
      if (item.note && item.level < level) aged[index] = { note: item.note, level, text: item.note.levels[level] ?? "" };
    }
  }
  return aged;
}

/** The parts of a summary. The notes that are left out share one part at the head of it, which `leftOut` writes. */
export function partsOf(items: readonly Item[], leftOut: (notes: readonly Kept[]) => string): { parts: string[]; shown: Shown[] } {
  const gone = items.flatMap(({ note, level }) => (note && level === LEFT_OUT ? [note] : []));
  const rest = items.filter(({ note, level }) => !note || level < LEFT_OUT);
  return {
    parts: [...(gone.length > 0 ? [leftOut(gone)] : []), ...rest.map(({ text }) => text)],
    shown: [...(gone.length > 0 ? [{ ids: gone.map(({ id }) => id), level: LEFT_OUT }] : []), ...rest.map(({ note, level }) => (note ? { ids: [note.id], level } : null))],
  };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** The notes that the compactions of a branch keep, by id. An entry of the session's file can hold anything, so each field is looked at. */
export function keptIn(details: readonly unknown[]): Map<string, Kept> {
  const found = new Map<string, Kept>();
  for (const each of details) {
    for (const note of isRecord(each) && Array.isArray(each.notes) ? each.notes : []) {
      if (!isRecord(note) || typeof note.id !== "string" || !Array.isArray(note.levels) || note.levels.length === 0 || !note.levels.every((level) => typeof level === "string")) continue;
      found.set(note.id, { id: note.id, from: String(note.from ?? "unknown"), to: String(note.to ?? "unknown"), levels: note.levels });
    }
  }
  return found;
}

/** The parts of the last summary with the notes behind them. */
export function itemsOf(parts: readonly string[], shown: unknown, kept: ReadonlyMap<string, Kept>): Item[] {
  const list: readonly unknown[] = Array.isArray(shown) && shown.length === parts.length ? shown : [];
  return parts.flatMap((text, index): Item[] => {
    const at = list[index];
    if (!isRecord(at) || !Array.isArray(at.ids) || typeof at.level !== "number") return [{ text, level: 0 }];
    const { level } = at;
    const notes = at.ids.flatMap((id) => kept.get(id) ?? []);
    // A note that no entry keeps any more leaves its text as it is.
    if (notes.length === 0 || notes.length < at.ids.length || (level !== LEFT_OUT && notes.length > 1)) return [{ text, level: 0 }];
    return notes.map((note) => ({ note, level, text: level === LEFT_OUT ? "" : text }));
  });
}
