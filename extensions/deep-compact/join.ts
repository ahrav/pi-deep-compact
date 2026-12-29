/** Shortens the oldest parts of a summary, and joins or cuts parts with no model. */
import { SYSTEM } from "./instructions.ts";

/** Headings of the checkpoint, each with its share of the room. One request writes each section, all at the same time. */
export const GROUPS: readonly { headings: readonly string[]; share: number }[] = [
  { headings: ["## Goal", "## Next Steps"], share: 0.2 },
  { headings: ["## Constraints & Preferences"], share: 0.25 },
  { headings: ["## Progress"], share: 0.17 },
  { headings: ["## Key Decisions"], share: 0.17 },
  { headings: ["## Critical Context"], share: 0.21 },
];

const HEADINGS: readonly string[] = GROUPS.flatMap(({ headings }) => headings);

/** Characters of one word in these texts, with its space. Paths and commands make words long. */
const CHARS_PER_WORD = 6;
export const wordsFor = (chars: number): number => Math.floor(chars / CHARS_PER_WORD);

/** Cuts text at the last line end inside `limit` and says so. */
export function clip(text: string, limit: number, note = "[Cut here at the length limit.]"): string {
  if (text.length <= limit) return text;
  const kept = text.slice(0, Math.max(0, limit - note.length - 1));
  const end = kept.lastIndexOf("\n");
  return `${end > kept.length / 2 ? kept.slice(0, end) : kept.replace(/[\ud800-\udbff]$/, "")}\n${note}`;
}

/** The lines of a checkpoint by their `## ` heading. Lines ahead of the first heading stand under "". */
export function sections(text: string): Map<string, string[]> {
  const found = new Map<string, string[]>();
  let lines: string[] = [];
  found.set("", lines);
  for (const line of text.split("\n")) {
    if (/^## \S/.test(line)) {
      const heading = line.trim();
      lines = found.get(heading) ?? [];
      found.set(heading, lines);
    } else if (line.trim()) lines.push(line.trimEnd());
  }
  return found;
}

type Section = { heading: string; lines: string[] };

/** Room for each of `sizes` in `limit`: the short ones take theirs first, and what they leave goes to the rest in equal shares. */
export function shares(sizes: readonly number[], limit: number): number[] {
  const share = new Array<number>(sizes.length).fill(0);
  let room = limit;
  for (const [at, index] of sizes.map((_, i) => i).sort((a, b) => (sizes[a] ?? 0) - (sizes[b] ?? 0)).entries()) {
    share[index] = Math.min(sizes[index] ?? 0, Math.floor(room / (sizes.length - at)));
    room -= share[index] ?? 0;
  }
  return share;
}

/**
 * Prints sections in at most `limit` characters. A short section leaves its room to the longer ones, and a section that
 * does not fit loses its oldest lines and says how many.
 */
function fit(parts: readonly Section[], limit: number): string {
  const NOTE = 60;
  const sizes = parts.map(({ heading, lines }) => lines.reduce((sum, line) => sum + line.length + 1, heading.length + 2));
  const share = shares(sizes, limit);
  return parts
    .map(({ heading, lines }, index) => {
      if ((sizes[index] ?? 0) <= (share[index] ?? 0)) return [heading, ...lines].join("\n");
      let size = heading.length + 2 + NOTE;
      let first = lines.length;
      while (first > 0 && size + (lines[first - 1]?.length ?? 0) + 1 <= (share[index] ?? 0)) size += (lines[--first]?.length ?? 0) + 1;
      // A last line that is longer than the share would leave nothing, so the section is cut from its end.
      if (first === lines.length) return clip([heading, ...lines].join("\n"), (share[index] ?? 0) - 2);
      return [heading, `[${first} older lines are left out here.]`, ...lines.slice(first)].join("\n");
    })
    .join("\n\n");
}

/** Lines with each item once: an item with the lines below it counts as the same only under the same sub-heading. */
function once(notes: readonly (readonly string[])[]): string[] {
  const blocks: { key: string; lines: string[] }[] = [];
  for (const lines of notes) {
    let under = "";
    let block: { key: string; lines: string[] } | undefined;
    for (const line of lines) {
      if (/^#{3,} /.test(line)) under = line;
      if (!block || /^(?:[-*]|\d+\.|#{3,}) /.test(line)) blocks.push((block = { key: under, lines: [] }));
      block.lines.push(line);
      block.key += `\n${line}`;
    }
  }
  const last = new Map(blocks.map(({ key }, index) => [key, index]));
  return blocks.filter(({ key, lines }, index) => /^#{3,} /.test(lines[0] ?? "") || last.get(key) === index).flatMap(({ lines }) => lines);
}

/**
 * Joins one group of sections with no model, oldest first. Under a finite `limit`, an item that stands in several notes is
 * printed where it stands last. It serves where the time limit or a fault ended the request for this group.
 */
export function joinPlainly(notes: readonly string[], headings: readonly string[], limit: number): string {
  const parsed = notes.map(sections);
  const known = new Set(GROUPS.flatMap((group) => group.headings));
  const parts = headings.map((heading): Section => {
    // Text under a heading of its own, or under none, belongs to the last section of all.
    const rest = heading === "## Critical Context";
    const taken = parsed.map((part) => [...(part.get(heading) ?? []), ...(rest ? [...part].filter(([name]) => !known.has(name)).flatMap(([name, extra]) => (name && extra.length ? [`#${name}`, ...extra] : extra)) : [])]);
    // Notes that fit are printed whole, since equal lines can stand under different labels.
    return { heading, lines: Number.isFinite(limit) ? once(taken) : taken.flat() };
  });
  return fit(parts, limit);
}

/** One text of at most `limit` characters with each heading once, whatever its headings are. */
export function tidy(text: string, limit: number): string {
  const parts = new Map<string, string[]>();
  for (const part of text.split(/^(?=## \S)/m)) {
    const heading = /^## \S/.test(part) ? (part.split("\n", 1)[0] ?? "").trim() : "";
    const body = heading ? part.slice(part.indexOf("\n") + 1 || part.length) : part;
    if (heading || body.trim()) parts.set(heading, [...(parts.get(heading) ?? []), body.trim()]);
  }
  const whole = [...parts].map(([heading, bodies]) => [heading, ...bodies].filter(Boolean).join("\n")).join("\n\n");
  if (whole.length <= limit) return whole;
  const lines = [...parts].map(([heading, bodies]) => ({ heading, lines: bodies.join("\n").split("\n").filter((line) => line.trim()) }));
  // Where each section would get less than a line and its notice, the text is cut from its end.
  return parts.size > 1 && limit / parts.size >= 100 ? fit(lines, limit) : clip(whole, limit);
}

/**
 * The sections of an answer under exactly these headings, or undefined where one of them is missing or empty. A section
 * that stands twice is joined, one of another group is left to its writer, and one of a name of its own goes under the
 * section ahead of it.
 */
export function pick(answer: string, headings: readonly string[]): string | undefined {
  const known = GROUPS.flatMap((group) => group.headings);
  const found = new Map<string, string[]>(headings.map((heading) => [heading, []]));
  let into = found.get(headings[0] ?? "");
  for (const part of answer.split(/^(?=## \S)/m)) {
    const line = part.split("\n", 1)[0]?.trim() ?? "";
    if (!line.startsWith("## ")) continue;
    if (known.includes(line)) into = found.get(line);
    const body = part.slice(part.indexOf("\n") + 1 || part.length).trim();
    if (body) into?.push(known.includes(line) ? body : `#${line}\n${body}`);
  }
  return headings.every((heading) => found.get(heading)?.length) ? headings.map((heading) => `${heading}\n${found.get(heading)?.join("\n")}`).join("\n\n") : undefined;
}

type Notes = readonly { label: string; text: string }[];

/** The texts that each request to shorten reads. As one system prompt they are the same for all of them, so a provider's cache can hold them. */
export const shortenTexts = (checkpoint: string, notes: Notes): string => `${SYSTEM}

<checkpoint>
${checkpoint}
</checkpoint>

${notes.map(({ label, text }) => `<notes label="${label}">\n${text}\n</notes>`).join("\n\n")}`;

/** The request that shortens one group of sections of the checkpoint in `shortenTexts`. */
export function shortenPrompt(headings: readonly string[], limit: number, rules: string): string {
  const others = HEADINGS.filter((heading) => !headings.includes(heading));
  return `The checkpoint above covers the older part of one coding-agent session. The notes behind it cover what came later, and a program carries them over whole. The agent that goes on reads your text first and the notes after it.

Write a shorter form of these sections of the checkpoint, with exactly these headings, in this order:
${headings.join("\n")}

Other writers write ${others.join(", ")} at the same moment. Leave their matters to them.

- Take each fact from the checkpoint. The notes tell you which facts still hold.
- Leave out what the notes say again, and what they report as done, lifted, replaced or dropped.
- Write at most ${wordsFor(limit)} words in all. This bound stands above every request to be complete. Use the room: while words are left, carry over each fact with its exact figures, names, paths, commands, errors, ids and reasons. A detail that you leave out is lost to the agent.
- Only when room is short, leave things out, and keep in this order: rules and limits in force, stops and holds that still stand, open work with its next step, who owns what, reasons for choices and for abandoned approaches, live ids, paths, numbers and commands that a next step needs. Shorten finished work first.
- Where a section holds nothing more, write "- none" below its heading.
${rules}
Output the sections alone.`;
}
