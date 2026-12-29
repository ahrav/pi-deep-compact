/**
 * The ledger: rules, decisions and open items of a session, one named line each. A model proposes changes in its notes, and
 * this file alone makes them. A line keeps its words from the moment it is written. It leaves the ledger only by its name
 * and with words that stand in the session.
 */
import type { Message } from "./spans.ts";

const KINDS = ["rule", "decision", "open"] as const;
type Kind = (typeof KINDS)[number];

export interface Line {
  kind: Kind;
  name: string;
  text: string;
}
/** A line that left the ledger, with the words that closed it. */
export interface Closed extends Line {
  by: string;
}
type Change = { do: "add"; kind: Kind; name: string; text: string } | { do: "close"; name: string; quote: string } | { do: "replace"; name: string; text: string; quote: string };

const TITLE = "## Ledger";
/** What parts the ledger from the text behind it. No line of a ledger is empty, so this stands behind its end alone. */
const RULER = "\n\n---\n\n";
/** Characters of one line. A longer one is cut as it comes in. */
const LINE_CHARS = 600;
/** Words of a quote have to be more than an answer that any message could hold. */
const QUOTE_CHARS = 8;

const plain = (text: string): string => text.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim().toLowerCase();
const nameOf = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 60) || "line";
const lineOf = (text: string): string => (text.length <= LINE_CHARS ? text : `${text.slice(0, text.lastIndexOf(" ", LINE_CHARS - 12) + 1 || LINE_CHARS - 12).trimEnd()} [cut here]`);

/** The ledger of a compaction's details. An entry of the session's file can hold anything, so each field is looked at. */
export const linesOf = (value: unknown): Line[] =>
  (Array.isArray(value) ? value : []).filter((line): line is Line => typeof line === "object" && line !== null && KINDS.includes(line.kind) && typeof line.name === "string" && typeof line.text === "string" && !/\n/.test(line.name + line.text));

const FORMS: readonly [RegExp, (match: string[]) => Change][] = [
  [/^add (rule|decision|open) *\[([^\]]+)\] *:? *([^\s:].*)$/i, ([, kind, name, text]) => ({ do: "add", kind: (kind ?? "").toLowerCase() as Kind, name: nameOf(name ?? ""), text: lineOf(text ?? "") })],
  [/^replace *\[([^\]]+)\] *:? *([^\s:].*?) *<= *["“](.+)["”]\.?$/i, ([, name, text, quote]) => ({ do: "replace", name: nameOf(name ?? ""), text: lineOf(text ?? ""), quote: quote ?? "" })],
  [/^close *\[([^\]]+)\] *:? *["“](.+)["”]\.?$/i, ([, name, quote]) => ({ do: "close", name: nameOf(name ?? ""), quote: quote ?? "" })],
];

/** Parts the changes to the ledger from the notes. The last line of a text that was cut can be half a line, so it does not count. */
export function takeChanges(notes: string, cut: boolean): { changes: Change[]; body: string } {
  const start = notes.search(/^## Ledger *$/m);
  if (start < 0) return { changes: [], body: notes };
  const behind = notes.slice(start + TITLE.length);
  const next = behind.search(/^## \S/m);
  const lines = (next < 0 ? behind : behind.slice(0, next)).split("\n");
  if (cut && next < 0) lines.pop();
  const changes = lines.flatMap((line) => {
    const words = line.trim().replace(/^[-*] +/, "");
    for (const [form, read] of FORMS) {
      const match = form.exec(words);
      if (match) return [read(match)];
    }
    return [];
  });
  return { changes, body: `${notes.slice(0, start)}${next < 0 ? "" : behind.slice(next)}`.trim() };
}

/** All text of a message, with the arguments of its calls. */
function wordsOf(message: Message): string {
  const found: string[] = [];
  const read = (value: unknown): void => {
    if (typeof value === "string") found.push(value);
    else if (typeof value === "object" && value !== null) Object.values(value).forEach(read);
  };
  read("content" in message ? message.content : message);
  return found.join("\n");
}

/** Holds the ledger while the changes of one compaction go in, stretch by stretch in the order of the session. */
export function openLedger(before: readonly Line[]) {
  let lines = [...before];
  const closed: Closed[] = [];

  const add = (line: Line) => {
    if (lines.some((known) => known.kind === line.kind && plain(known.text) === plain(line.text))) return;
    let name = line.name;
    // Two lines under one name can both hold, so the later one gets a name of its own.
    for (let n = 2; lines.some((known) => known.name === name); n++) name = `${line.name}-${n}`;
    lines.push({ ...line, name });
  };

  /** Makes the changes that the notes on `messages` ask for. */
  const apply = (changes: readonly Change[], messages: readonly Message[]) => {
    const said = (ofUser: boolean) => plain(messages.filter(({ role }) => !ofUser || role === "user").map(wordsOf).join("\n"));
    let user: string | undefined;
    let all: string | undefined;
    for (const change of changes) {
      if (change.do === "add") {
        add({ kind: change.kind, name: change.name, text: change.text });
        continue;
      }
      const at = lines.findIndex(({ name }) => name === change.name);
      const line = lines[at];
      const quote = plain(change.quote);
      if (!line) {
        // A stretch does not see the lines that an earlier one of this compaction adds. What it lifts there stands as a line behind them.
        const known = closed.some(({ name }) => name === change.name);
        if (change.do === "replace") add({ kind: "rule", name: change.name, text: change.text });
        else if (!known) add({ kind: "rule", name: `${change.name}-ended`, text: lineOf(`No longer in force: ${change.name}. The words that ended it: "${change.quote}"`) });
        continue;
      }
      // The user alone lifts a rule. A decision ends and an item is done by any words of the session. A later line can speak for either.
      const words = line.kind === "rule" ? (user ??= said(true)) : (all ??= said(false));
      const stands = quote.length >= QUOTE_CHARS && (words.includes(quote) || lines.slice(at + 1).some(({ text }) => plain(text).includes(quote)));
      if (stands) {
        lines = lines.filter((other) => other !== line);
        closed.push({ ...line, by: change.quote });
      }
      if (change.do === "replace") add({ kind: line.kind, name: change.name, text: change.text });
    }
  };

  return { apply, lines: (): readonly Line[] => lines, closed: (): readonly Closed[] => closed };
}

const NAMES: Record<Kind, string> = { rule: "Rules", open: "Open items", decision: "Decisions" };
const print = ({ name, text }: Line): string => `- [${name}] ${text}`;

/**
 * The ledger as the agent reads it, in at most `limit` characters. Where it is longer, rules claim the room first, then open
 * items, then decisions, and of each kind the latest lines. A line that is left out still holds, and `where` says how to read it.
 */
export function printLedger(lines: readonly Line[], limit: number, where: string): string {
  if (lines.length === 0) return "";
  const head = `${TITLE}\n\nThe rules, open items and decisions of the whole session, the oldest first. Each line has the words it was first written in. Where two disagree, the later one counts.`;
  const order: readonly Kind[] = ["rule", "open", "decision"];
  const notice = (count: number, kind: Kind) => `[${count} older ${count === 1 ? "line" : "lines"} of this kind (${kind}) did not fit here and still hold. ${where}]`;
  let room = limit - head.length - order.reduce((sum, kind) => sum + NAMES[kind].length + notice(9_999, kind).length + 8, 0);
  const blocks = order.flatMap((kind) => {
    const own = lines.filter((line) => line.kind === kind);
    if (own.length === 0) return [];
    let first = own.length;
    for (; first > 0; first--) {
      const size = print(own[first - 1] as Line).length + 1;
      if (size > room) break;
      room -= size;
    }
    return [[`### ${NAMES[kind]}`, ...(first > 0 ? [notice(first, kind)] : []), ...own.slice(first).map(print)].join("\n")];
  });
  const text = [head, ...blocks].join("\n\n");
  return text.length <= limit ? text : `${TITLE}\n\n[${lines.length} lines did not fit here and still hold. ${where}]`.slice(0, limit);
}

/** The whole ledger for the writer of notes. */
export const listLedger = (lines: readonly Line[]): string => lines.map((line) => `- ${line.kind} [${line.name}] ${line.text}`).join("\n") || "- none";

export const behindLedger = (ledger: string, text: string): string => (ledger ? `${ledger}${RULER}${text}` : text);
/** The text behind the ledger of a summary. */
export const withoutLedger = (text: string): string => (text.startsWith(`${TITLE}\n`) && text.includes(RULER) ? text.slice(text.indexOf(RULER) + RULER.length) : text);

/** The ledger as a part of a summary that has none, under the headings that hold such lines there. */
export function ledgerAsPart(lines: readonly Line[]): string {
  const headings: readonly [Kind, string][] = [["rule", "## Constraints & Preferences"], ["decision", "## Key Decisions"], ["open", "## Next Steps"]];
  return headings.flatMap(([kind, heading]) => {
    const own = lines.filter((line) => line.kind === kind);
    return own.length > 0 ? [[heading, ...own.map(({ text }) => `- ${text}`)].join("\n")] : [];
  }).join("\n\n");
}
