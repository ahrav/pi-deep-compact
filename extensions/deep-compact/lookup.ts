/**
 * The tool that opens what a summary leaves out. All of it stands in the session's file: the notes of each compaction by
 * their ids, the ledger with the lines that were closed, and the messages themselves.
 */
import { buildContextEntries, convertToLlm, type ExtensionAPI, type SessionEntry, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { keptIn } from "./aging.ts";
import { linesOf, listLedger } from "./ledger.ts";

export const LOOKUP = "compaction_lookup";
/** Characters of one answer. A longer text comes in pages. */
const PAGE_CHARS = 16_000;
/** Characters of one line that a search finds, and lines that it gives. */
const HIT_CHARS = 300;
const MOST_HITS = 40;

interface Source {
  id: string;
  title: string;
  text: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const detailsOf = (branch: readonly SessionEntry[]): unknown[] => branch.flatMap((entry) => (entry.type === "compaction" ? [entry.details] : []));

/** The notes that the compactions of a branch keep, in full. */
const notesIn = (branch: readonly SessionEntry[]): Source[] => [...keptIn(detailsOf(branch)).values()].map(({ id, from, to, levels }) => ({ id, title: `notes on the messages from ${from} to ${to} UTC`, text: levels[0] ?? "" }));

/** The ledger as it stands, and each line that a compaction closed. */
function ledgerIn(branch: readonly SessionEntry[]): Source | undefined {
  const ledgers = detailsOf(branch).filter(isRecord).filter(({ ledger }) => Array.isArray(ledger));
  if (ledgers.length === 0) return undefined;
  const closed = ledgers.flatMap(({ closed: lines }) => (Array.isArray(lines) ? lines : [])).flatMap((line) => linesOf([line]).map((read) => `- ${read.kind} [${read.name}] ${read.text}\n  closed by: "${String((line as { by?: unknown }).by)}"`));
  return { id: "ledger", title: "the ledger", text: [`In force, the oldest first:\n${listLedger(linesOf(ledgers.at(-1)?.ledger))}`, ...(closed.length > 0 ? [`Closed:\n${closed.join("\n")}`] : [])].join("\n\n") };
}

/** The messages that the context does not hold any more, each under the id of its entry. */
function messagesIn(branch: readonly SessionEntry[]): Source[] {
  const seen = new Set(buildContextEntries([...branch]).map(({ id }) => id));
  return branch.flatMap((entry) => {
    if (seen.has(entry.id) || entry.type === "compaction") return [];
    const words = convertToLlm(sessionEntryToContextMessages(entry)).filter(({ role }) => role !== "system").map((message) => {
      const { role, content } = message;
      const text = typeof content === "string" ? content : content.map((block) => (block.type === "text" ? block.text : block.type === "toolCall" ? `${block.name} ${JSON.stringify(block.arguments)}` : "")).filter(Boolean).join("\n");
      return { role, text };
    });
    const text = words.map((each) => each.text).join("\n");
    return text ? [{ id: entry.id, title: `${words[0]?.role === "toolResult" ? "tool result" : words[0]?.role} at ${entry.timestamp.slice(0, 16)}`, text }] : [];
  });
}

/** One page of a text, with the place of the next one. */
function page({ id, title, text }: Source, offset: number): string {
  const from = Math.min(Math.max(0, offset), text.length);
  const end = text.length - from <= PAGE_CHARS ? text.length : Math.max(text.lastIndexOf("\n", from + PAGE_CHARS), from + PAGE_CHARS / 2);
  return [`[${id}: ${title}${from > 0 ? `, from character ${from}` : ""}]`, text.slice(from, end), ...(end < text.length ? [`[${text.length - end} more characters. Call ${LOOKUP} with id "${id}" and offset ${end} for them.]`] : [])].join("\n");
}

/** The lines that hold all words of `search`, those of the notes and the ledger ahead of those of the messages, the latest first. */
function find(sources: readonly Source[], search: string): string {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  const hits: string[] = [];
  let count = 0;
  for (const { id, title, text } of sources) {
    const lines = text.split("\n").filter((line) => words.every((word) => line.toLowerCase().includes(word)));
    count += lines.length;
    if (lines.length === 0 || hits.length >= MOST_HITS) continue;
    const shown = lines.slice(0, Math.min(5, MOST_HITS - hits.length)).map((line) => {
      const at = Math.max(0, line.toLowerCase().indexOf(words[0] ?? "") - HIT_CHARS / 3);
      return `${at > 0 ? "... " : ""}${line.slice(at, at + HIT_CHARS).trim()}${line.length > at + HIT_CHARS ? " ..." : ""}`;
    });
    hits.push(...shown.map((line, index) => (index === 0 ? `[${id}: ${title}]\n${line}` : line)));
  }
  if (count === 0) return `No line holds all of these words: ${words.join(", ")}. Try fewer words, or another spelling.`;
  return [hits.join("\n"), `[${count} ${count === 1 ? "line" : "lines"} in all${count > hits.length ? `, ${hits.length} shown` : ""}. Call ${LOOKUP} with the id in the brackets to read on.]`].join("\n\n");
}

/** What the tool answers. With no `id` and no `search` it lists what there is. */
export function lookUp(branch: readonly SessionEntry[], { id, search, offset = 0 }: { id?: string; search?: string; offset?: number }): string {
  const notes = notesIn(branch);
  const ledger = ledgerIn(branch);
  if (id && id !== "list") {
    const wanted = id.trim().replace(/^\[?(?:notes )?|\]$/gi, "");
    const found = [...notes, ...(ledger ? [ledger] : [])].find((source) => source.id === wanted) ?? messagesIn(branch).find((source) => source.id === wanted);
    return found ? page(found, offset) : `Nothing stands under the id "${id}". Call ${LOOKUP} with no arguments for the ids, or with words to search for.`;
  }
  if (search?.trim()) return find([...(ledger ? [ledger] : []), ...notes.reverse(), ...messagesIn(branch).reverse()], search);
  if (notes.length === 0 && !ledger) return "This session has no compaction with notes yet.";
  return page({ id: "list", title: "what the compactions of this session keep", text: [...(ledger ? ["- ledger: each rule, decision and open item, with the closed ones"] : []), ...notes.map((note) => `- ${note.id}: ${note.title}, ${note.text.length} characters`), "The messages ahead of the last compaction have ids too. A search gives them."].join("\n") }, offset);
}

export function registerLookup(pi: ExtensionAPI): void {
  pi.registerTool({
    name: LOOKUP,
    label: "Compaction lookup",
    description: `Opens what the summary of this session leaves out: the full notes behind a part, the ledger with its closed lines, and each message from before the last compaction. Give an id to read a text, or words to find lines that hold all of them. With neither it lists the ids. It reads this session alone and changes nothing.`,
    promptSnippet: "Read what the summary of a compaction leaves out",
    promptGuidelines: [`Use ${LOOKUP} when the summary of the session lacks a detail that the work needs, such as an exact command, an error text or the reason for a decision, before you guess it or work it out again.`],
    parameters: Type.Object({
      id: Type.Optional(Type.String({ description: 'The id of a text: of notes such as "3.2", "ledger", or the id of a message from a search' })),
      search: Type.Optional(Type.String({ description: "Words that a line has to hold, in any case and order" })),
      offset: Type.Optional(Type.Number({ description: "The character to start from, for a text in pages" })),
    }),
    annotations: { readOnlyHint: true },
    execute: async (_id, params, _signal, _onUpdate, ctx) => ({ content: [{ type: "text", text: lookUp(ctx.sessionManager.getBranch(), params) }], details: undefined }),
  });
}
