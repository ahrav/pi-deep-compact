/** Joins notes on the stretches of a session into one checkpoint of a bounded length. */

/** Headings of the checkpoint, each with its share of the room. One request writes each section, all at the same time. */
export const GROUPS: readonly { headings: readonly string[]; share: number }[] = [
  { headings: ["## Goal", "## Next Steps"], share: 0.2 },
  { headings: ["## Constraints & Preferences"], share: 0.25 },
  { headings: ["## Progress"], share: 0.17 },
  { headings: ["## Key Decisions"], share: 0.17 },
  { headings: ["## Critical Context"], share: 0.21 },
];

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

/**
 * Joins one group of sections with no model: each line once, the newest lines first in the claim on the room, printed
 * oldest first. It serves where the time limit or a fault ended the request for this group.
 */
export function joinPlainly(notes: readonly string[], headings: readonly string[], limit: number): string {
  const parsed = notes.map(sections);
  const known = new Set(GROUPS.flatMap((group) => group.headings));
  const room = Math.floor(limit / headings.length);
  return headings
    .map((heading, at) => {
      // Text under a heading of its own, or under none, belongs to the last section of the last group.
      const rest = heading === "## Critical Context" && at === headings.length - 1;
      const lines = parsed.flatMap((part) => [...(part.get(heading) ?? []), ...(rest ? [...part].filter(([name]) => !known.has(name)).flatMap(([, extra]) => extra) : [])]);
      const last = new Map(lines.map((line, index) => [line.trim(), index]));
      // A sub-heading stays with the lines below it, so it can stand more than once.
      const once = lines.filter((line, index) => line.startsWith("### ") || last.get(line.trim()) === index);
      const kept: string[] = [];
      let size = heading.length + 60;
      while (once.length > 0 && size + (once.at(-1)?.length ?? 0) + 1 <= room) {
        const line = once.pop() ?? "";
        size += line.length + 1;
        kept.unshift(line);
      }
      if (once.length > 0) kept.unshift(`[${once.length} older lines are left out here.]`);
      return [heading, ...kept].join("\n");
    })
    .join("\n\n");
}

/**
 * The sections of an answer under exactly these headings, or undefined where one of them is missing or empty. A section
 * that stands twice is joined, one of another group is left to its writer, and one of a name of its own goes under the
 * section ahead of it.
 */
export function pick(answer: string, headings: readonly string[]): string | undefined {
  const known = GROUPS.flatMap((group) => group.headings);
  const found = new Map<string, string[]>(headings.map((heading) => [heading, []]));
  let into: string[] | undefined;
  for (const part of answer.split(/^(?=## \S)/m)) {
    const line = part.split("\n", 1)[0]?.trim() ?? "";
    if (!line.startsWith("## ")) continue;
    if (known.includes(line)) into = found.get(line);
    const body = part.slice(part.indexOf("\n") + 1 || part.length).trim();
    if (body) into?.push(known.includes(line) ? body : `#${line}\n${body}`);
  }
  return headings.every((heading) => found.get(heading)?.length) ? headings.map((heading) => `${heading}\n${found.get(heading)?.join("\n")}`).join("\n\n") : undefined;
}

/** The request for one group of sections. */
export function joinPrompt(notes: readonly { label: string; text: string }[], headings: readonly string[], limit: number, rules: string): string {
  const others = GROUPS.flatMap((group) => group.headings).filter((heading) => !headings.includes(heading));
  return `${notes.map(({ label, text }) => `<notes label="${label}">\n${text}\n</notes>`).join("\n\n")}

The notes above cover one coding-agent session, oldest first. Together they replace the session's older messages: the agent that goes on has only the finished checkpoint and its most recent messages.

Write these sections of the checkpoint, with exactly these headings, in this order:
${headings.join("\n")}

Other writers write ${others.join(", ")} at the same moment. Leave their matters to them.

- State each matter once. Join what several notes say about it.
- Where notes disagree, the later notes hold. Name the earlier value only where the change itself matters.
- An item that later notes report as done, lifted, replaced or dropped is no longer open or in force.
- Write at most ${wordsFor(limit)} words in all. This bound stands above every request to be complete. Use the room: while words are left, carry over each fact of the notes with its exact figures, names, paths, commands, errors, ids and reasons. A detail that you leave out is lost to the agent.
- Only when room is short, leave things out, and keep in this order: rules and limits in force, stops and holds that still stand, open work with its next step, who owns what, reasons for choices and for abandoned approaches, live ids, paths, numbers and commands that a next step needs. Shorten finished work first.
${rules}
Output the sections alone.`;
}
