/**
 * Writes one checkpoint of a long span. Notes on each segment are written at the same time, each from the messages
 * themselves, and they stand whole as the parts of the summary. Parts of earlier compactions stay as they are while all
 * parts fit into `maxChars` characters. Behind that the model shortens the oldest ones. All of it ends inside
 * `timeLimitMs`.
 */
import { randomUUID } from "node:crypto";
import { normalizeContext, type Usage } from "@earendil-works/pi-ai";
import { compact } from "@earendil-works/pi-coding-agent";
import { age, type Item, type Kept, levelsOf, partsOf, type Shown, takeShorter } from "./aging.ts";
import { JOIN_RULES, NOTES, SHORTER } from "./instructions.ts";
import { clip, GROUPS, joinPlainly, pick, shares, shortenPrompt, shortenTexts, tidy, wordsFor } from "./join.ts";
import { behindLedger, type Closed, type Line, listLedger, openLedger, printLedger, takeChanges } from "./ledger.ts";
import { keyOf, type Message, type Note, plan, shrink, sizer, type Stretch, widenToolResults, windowLimit } from "./spans.ts";
import { Barred, Stopped, type Stream, TooLarge, TooLong } from "./stops.ts";

type CompactArgs = Parameters<typeof compact>;
export type Preparation = CompactArgs[0];
export type Compaction = Awaited<ReturnType<typeof compact>>;
type FileOps = Preparation["fileOps"];

const PARALLEL_REQUESTS = 8;
/** Characters of the notes on one segment. One request writes them in about 90 seconds at 150 tokens a second. */
const NOTE_CHARS = 50_000;
/** Characters of notes that the shortest segment may have, where all notes together have room for it. */
const LEAST_NOTE = 2_000;
/** With an earlier checkpoint, the share of the summary's length that all new notes may take. */
export const NEW_SHARE = 0.6;
/** With an earlier checkpoint, the share of the time limit that the notes may use. Its shortening has the rest. */
const NOTES_TIME = 0.6;
/** How long the other requests to shorten wait for the first one to begin its answer. From then on the provider's cache holds the text that they share. */
const LEAD_MS = 15_000;
/** The time inside the limit that a request behind its abort and the plain join may use. */
const MARGIN_MS = 3_000;
/** How long a failed compaction waits for its other requests, since one of them can still report a stop. */
const SETTLE_MS = 1_500;
const rank = (stop: Stopped) => (stop instanceof Barred ? 0 : ["again", "doubt", "closed"].indexOf(stop.kind) + 1);
/** The share of the summary that pi's file lists may take. */
const LISTS_SHARE = 0.1;
/** The share of the summary that the ledger may take. */
const LEDGER_SHARE = 0.4;

const noFiles = (): FileOps => ({ read: new Set(), written: new Set(), edited: new Set() });

export function addUsage(first: Usage | undefined, second: Usage | undefined): Usage | undefined {
  if (!first || !second) return first ?? second;
  const optional = (key: "cacheWrite1h" | "reasoning" | "imageOutput") =>
    first[key] === undefined && second[key] === undefined ? {} : { [key]: (first[key] ?? 0) + (second[key] ?? 0) };
  return {
    input: first.input + second.input,
    output: first.output + second.output,
    cacheRead: first.cacheRead + second.cacheRead,
    cacheWrite: first.cacheWrite + second.cacheWrite,
    ...optional("cacheWrite1h"),
    ...optional("reasoning"),
    ...optional("imageOutput"),
    totalTokens: first.totalTokens + second.totalTokens,
    cost: {
      input: first.cost.input + second.cost.input,
      output: first.cost.output + second.cost.output,
      cacheRead: first.cost.cacheRead + second.cost.cacheRead,
      cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
      total: first.cost.total + second.cost.total,
    },
  };
}

const FILE_LISTS = /(?:\n+<(read-files|modified-files)>\n[^<]*<\/\1>)+\s*$/;

/** Splits pi's file lists from the end of a summary. */
export function splitFileLists(summary: string): { body: string; lists: string } {
  // Pi puts the lists behind a blank line. An empty answer has no text ahead of them.
  const at = `\n${summary}`.search(FILE_LISTS);
  if (at < 0) return { body: summary, lists: "" };
  const start = Math.max(0, at - 1);
  return { body: summary.slice(0, start), lists: summary.slice(start) };
}

/** Pi's file lists in at most `limit` characters. The first names stay, and modified files come first in the claim on the room. */
export function fileLists({ readFiles, modifiedFiles }: Pick<Details, "readFiles" | "modifiedFiles">, limit: number): string {
  let room = limit;
  const list = (tag: string, files: readonly string[]) => {
    if (files.length === 0) return "";
    room -= 2 * tag.length + 60;
    const kept = files.filter((file) => (room -= file.length + 1) >= 0);
    const left = files.length - kept.length;
    return `<${tag}>\n${[...kept, ...(left ? [`[${left} more]`] : [])].join("\n")}\n</${tag}>`;
  };
  const modified = list("modified-files", modifiedFiles);
  return [list("read-files", readFiles), modified].filter(Boolean).join("\n\n");
}

/** What a compaction of this extension stores: pi's file lists, whole, with the file that was touched last at the head of each. */
export interface Details {
  readFiles: string[];
  modifiedFiles: string[];
  /** The parts of the summary, oldest first. */
  parts: string[];
  /** Every line of the ledger that holds, also one that the text of the summary has no room for. */
  ledger?: readonly Line[];
  /** The lines that this compaction closed. */
  closed?: readonly Closed[];
  /** The notes that this compaction wrote, with their shorter versions. */
  notes?: readonly Kept[];
  /** What each of the parts shows. */
  shown?: readonly Shown[];
}

const PARTS_NOTE = "This summary is in parts, oldest first. Each part covers its own stretch of the work. Where two parts disagree, the later part is current.";
/** Characters of a part's own heading and rule. */
const PART_CHARS = 40;
/** What is left of the oldest parts has at least this share of the summary, where the new notes keep to their length. */
const OLD_SHARE = 0.25;
/** The same where the new notes are longer than asked for. */
const LEAST_SHARE = 0.1;
export const joinParts = (parts: readonly string[]): string =>
  parts.length === 1 ? (parts[0] ?? "") : [PARTS_NOTE, ...parts.map((part, index) => `# Part ${index + 1} of ${parts.length}\n\n${part}`)].join("\n\n---\n\n");

/** The start of the line that names a stretch with no notes. */
const LOST = "- The time limit ended the notes on the ";
/** Lines of that kind that one part keeps, and the one line that counts the older ones. */
const MOST_LOST = 12;
const OLDER = /the messages of (\d+) earlier stretches/;

/** The lines of `from` that name a stretch with no notes, in at most half of `limit`. The newest stay, and one line counts the others. */
function omissions(from: string, limit: number): string {
  // Two parts can hold the same count of older stretches, and both counts stand.
  const lines = from.split("\n").filter((line) => line.startsWith(LOST)).filter((line, index, all) => OLDER.test(line) || all.indexOf(line) === index);
  let first = lines.length;
  for (let size = 0; first > 0 && lines.length - first < MOST_LOST; first--) if ((size += (lines[first - 1]?.length ?? 0) + 1) > limit / 2) break;
  const older = lines.slice(0, first).reduce((sum, line) => sum + Number(OLDER.exec(line)?.[1] ?? 1), 0);
  return [...(older ? [`${LOST}messages of ${older} earlier stretches.`] : []), ...lines.slice(first)].join("\n");
}

/** `text` in at most `limit` characters, with each line of `from` that names a stretch with no notes. */
function cutTo(text: string, limit: number, from = text): string {
  const lost = omissions(from, limit);
  if (text.length <= limit && (from === text || !lost)) return text;
  if (!lost) return tidy(text, limit);
  return `${tidy(text.split("\n").filter((line) => !line.startsWith(LOST)).join("\n").trim(), limit - lost.length - 2)}\n\n${lost}`.trim();
}

export interface FoldOptions {
  model: CompactArgs[1];
  effort: CompactArgs[6];
  /** Characters of the whole summary, file lists included. */
  maxChars: number;
  timeLimitMs: number;
  /** Text that a person typed behind /compact. */
  focus?: string;
  stream: Stream;
  signal?: AbortSignal;
  /** The parts of the last compaction's summary, oldest first. */
  earlier?: readonly string[];
  /** The session's file, named where a stretch has no notes. */
  sessionFile?: string;
  /** The ledger of the session so far. Without it the notes hold the rules, as the parts do. */
  ledger?: readonly Line[] | undefined;
  /** The parts of `earlier` with the notes behind them, where old notes give way to their shorter versions. */
  aged?: readonly Item[] | undefined;
  /** The number of this compaction in its branch. With it the notes get ids, and the details keep them. */
  ordinal?: number | undefined;
  /** The name of the tool that opens the notes and the ledger, where the agent has one. */
  tool?: string | undefined;
  /** Notes on stretches of this span that an earlier try finished. */
  held?: readonly Note[];
  /** Gets each note as it is finished, also where the compaction fails later. */
  onNote?: (note: Note) => void;
  onProgress?: (done: number, count: number) => void;
  /** Asks for the notes on a stretch behind the agent's own conversation, which the provider's cache holds. Undefined where that brings none. */
  live?: Live | undefined;
  /** Characters of one note at most, where the caller knows how many there will be. */
  noteChars?: number | undefined;
}

export type Live = (stretch: readonly Message[], instructions: string, signal: AbortSignal) => Promise<{ text: string; usage?: Usage } | undefined>;

/** All that shapes a note beside its messages. A note of another form does not count. */
export const formOf = ({ focus, ledger, aged }: Pick<FoldOptions, "focus" | "ledger" | "aged">): string => JSON.stringify([focus ?? "", ledger !== undefined, aged !== undefined]);

const time = (message: Message | undefined) => (message?.timestamp ? new Date(message.timestamp).toISOString().slice(0, 16) : "unknown");

/**
 * Summarizes the span of `preparation` and returns pi's compaction result for it. A failure of one request ends the
 * others and rejects. A request that the time limit ends does not: its stretch stands with the notes written by then,
 * and an earlier checkpoint that is not shortened in time loses its oldest lines.
 */
export async function foldCompaction(preparation: Preparation, options: FoldOptions): Promise<Compaction & { details: Details }> {
  const { model, effort, maxChars, focus, onProgress, aged, ordinal } = options;
  const parts = aged ? aged.flatMap(({ text }) => text || []) : (options.earlier ?? []);
  const earlier = parts.length > 0;
  const end = Date.now() + options.timeLimitMs - MARGIN_MS;
  const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
  if (messages.length === 0) throw new Error("there is nothing to summarize");
  const form = formOf(options);
  const ledger = options.ledger && openLedger(options.ledger);
  const listed = options.ledger && listLedger(options.ledger);
  const stretches = plan(messages, options.held ?? [], { form, contextWindow: model.contextWindow, most: PARALLEL_REQUESTS, sizeOf: sizer() });

  // One failed request makes the compaction fail, so it also stops the others.
  const failure = new AbortController();
  const hard = options.signal ? AbortSignal.any([options.signal, failure.signal]) : failure.signal;
  let usage: Usage | undefined;
  let stop: Stopped | undefined;
  const running = new Set<Promise<unknown>>();

  /** Text of one request, or what it had by `until`. `cut` tells which. */
  const ask = async (until: number, request: (signal: AbortSignal) => Promise<{ text: string; usage?: Usage }>) => {
    hard.throwIfAborted();
    // A timer can fire a millisecond early.
    if (Date.now() >= until - 1) return { text: "", cut: true };
    const clock = AbortSignal.timeout(Math.max(1, Math.ceil(until - Date.now())));
    const signal = AbortSignal.any([hard, clock]);
    const asked = request(signal);
    running.add(asked);
    try {
      const answer = await asked;
      hard.throwIfAborted();
      usage = addUsage(usage, answer.usage);
      return { text: answer.text.trim(), cut: signal.aborted };
    } catch (error) {
      if (error instanceof Stopped) {
        // The strongest stop goes ahead, since it has to leave its mark. A bar leaves none.
        if (!stop || rank(error) > rank(stop)) stop = error;
        failure.abort();
      }
      if (error instanceof Stopped || hard.aborted || !clock.aborted) throw error;
      return { text: "", cut: true };
    } finally {
      running.delete(asked);
    }
  };

  const lines = focus ? `\nThe user also asks: ${focus}` : "";
  const instructionsFor = (limit: number) => `${NOTES(wordsFor(limit), listed)}${aged ? SHORTER(wordsFor(limit)) : ""}${lines}`;
  const summarizeAt = (level: CompactArgs[6], part: readonly Message[], until: number, limit: number) =>
    ask(until, async (signal) => {
      const instructions = instructionsFor(limit);
      const result = await compact(
        { ...preparation, messagesToSummarize: [...part], turnPrefixMessages: [], isSplitTurn: false, previousSummary: undefined, fileOps: noFiles() },
        model, undefined, undefined, instructions, signal, level, options.stream, undefined, { enabled: false, maxRetries: 0, baseDelayMs: 0 },
      );
      return { text: result.summary, usage: result.usage };
    });
  /**
   * The notes on one stretch. An answer that reached the output limit gets one more try at half the length and low effort. A
   * text that exceeds the context window gets one more try at half its size.
   */
  const summarize = async ({ messages: stretch, size, coming }: Stretch, until: number, limit: number): Promise<{ text: string; cut: boolean; known?: boolean }> => {
    if (coming) {
      const { text } = await ask(until, async (signal) => {
        const gone = new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
        return { text: (await Promise.race([coming, gone])) ?? "" };
      });
      if (text) return { text, cut: false, known: true };
    }
    if (options.live) {
      const { live } = options;
      // A stop ends the compaction inside `ask`. After any other failure the stretch goes out by itself.
      const answer = await ask(until, async (signal) => (await live(stretch, instructionsFor(limit), signal)) ?? { text: "" }).catch((error: unknown) => {
        if (error instanceof Stopped || hard.aborted) throw error;
        return { text: "", cut: false };
      });
      if (answer.text || answer.cut) return answer;
    }
    let part = widenToolResults(stretch);
    let level = effort;
    let length = limit;
    const seen = new Set<unknown>();
    for (;;) {
      try {
        return await summarizeAt(level, part, until, length);
      } catch (error) {
        const kind = error instanceof TooLong ? TooLong : error instanceof TooLarge ? TooLarge : undefined;
        if (!kind || seen.has(kind)) throw error;
        seen.add(kind);
        if (kind === TooLong) [level, length] = ["low", Math.floor(limit / 2)];
        else part = shrink(stretch, Math.min(size, windowLimit(model.contextWindow)) / 2);
      }
    }
  };

  /**
   * What of the oldest parts still holds beside the new notes, in at most `limit` characters: one request for each group of
   * sections. The first one writes the shared text to the provider's cache, and the others start behind it and read it there.
   */
  const shorten = async (oldest: readonly string[], notes: readonly { label: string; text: string }[], limit: number): Promise<string> => {
    const systemPrompt = shortenTexts(joinParts(oldest), notes);
    const sessionId = randomUUID();
    let begin!: (held: boolean) => void;
    const begun = new Promise<boolean>((resolve) => { begin = resolve; });
    const timer = setTimeout(() => begin(false), LEAD_MS);
    const write = async ({ headings, share }: (typeof GROUPS)[number], cached: boolean) => {
      const length = Math.floor(limit * share);
      const plain = () => joinPlainly(oldest, headings, length);
      const request = (level: CompactArgs[6], chars: number) =>
        ask(end, async (signal) => {
          const prompt = shortenPrompt(headings, chars, headings.includes("## Constraints & Preferences") ? `${JOIN_RULES}${lines}\n` : lines);
          const context = normalizeContext({ systemPrompt, messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] });
          const reasoning = model.reasoning && level && level !== "off" ? { reasoning: level } : {};
          const answer = await (await options.stream(model, context, { signal, sessionId, disableContinuation: true, cacheRetention: cached ? "short" : "none", onProviderStreamEvent: () => begin(true), ...reasoning })).result();
          begin(answer.stopReason === "stop");
          return { text: answer.content.map((block) => (block.type === "text" ? block.text : "")).join(""), usage: answer.usage };
        });
      try {
        const { text, cut } = await request(effort, length).catch((error: unknown) => {
          if (error instanceof TooLong) return request("low", Math.floor(length / 2));
          throw error;
        });
        return (cut ? undefined : pick(text, headings)) ?? plain();
      } catch (error) {
        if (error instanceof Stopped || hard.aborted) throw error;
        return plain();
      } finally {
        begin(false);
      }
    };
    // Where the cache does not hold the text by then, the others go as plain input, since a write to the cache costs more.
    try {
      return (await Promise.all(GROUPS.map(async (group, index) => write(group, index === 0 || (await begun))))).join("\n\n");
    } finally {
      clearTimeout(timer);
    }
  };

  try {
    const { readFiles, modifiedFiles } = filesOf(preparation.fileOps, messages);
    const lists = fileLists({ readFiles, modifiedFiles }, maxChars * LISTS_SHARE);
    const whole = maxChars - (lists ? lists.length + 2 : 0);
    const where = `They stand in ${options.sessionFile || "the session's file"}, in the last entry of type "compaction" under details.ledger.${options.tool ? ` Call ${options.tool} with the id "ledger" to read them.` : ""}`;
    const printed = () => (ledger ? printLedger(ledger.lines(), Math.floor(whole * LEDGER_SHARE), where) : "");
    // The ledger stands ahead of the parts and takes its room first.
    let room = whole - behindLedger(printed(), "").length;
    const until = earlier ? Date.now() + (end - Date.now()) * NOTES_TIME : end;
    // The length of the notes follows the length of their stretch.
    const budget = Math.floor(room * (earlier ? NEW_SHARE : 1));
    const least = Math.min(LEAST_NOTE, budget / (2 * stretches.length));
    const total = stretches.reduce((sum, { size }) => sum + size, 0) || 1;
    const lengthOf = (size: number) => Math.min(options.noteChars ?? NOTE_CHARS, NOTE_CHARS, Math.floor(least + ((budget - least * stretches.length) * size) / total));
    const results = stretches.map(({ held }) => ({ text: held ?? "", cut: false }));
    const waiting = stretches.map((stretch, index) => ({ ...stretch, index })).filter(({ held }) => held === undefined);
    // A note that is being written needs no place among the requests.
    const flying = waiting.filter(({ coming }) => coming).length;
    let done = stretches.length - waiting.length;
    onProgress?.(done, stretches.length);
    const worker = async (): Promise<void> => {
      for (let stretch = waiting.shift(); stretch; stretch = waiting.shift()) {
        const { at, messages: part, size, index } = stretch;
        const result = await summarize(stretch, until, lengthOf(size));
        results[index] = result;
        // Whoever writes a note that was on its way keeps it too.
        if (!result.cut && !result.known) options.onNote?.({ at, count: part.length, key: keyOf(part, form), text: result.text });
        onProgress?.(++done, stretches.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_REQUESTS + flying, waiting.length) }, worker));
    if (results.every(({ text }) => !text)) throw new Error("no summary came inside the time limit");

    const file = options.sessionFile || "the session's file";
    const written: Kept[] = [];
    const notes = results.map(({ text: answer, cut }, index) => {
      const part = stretches[index]?.messages ?? [];
      const [from, to] = [time(part[0]), time(part.at(-1))];
      const span = `messages from ${from} to ${to} UTC`;
      const lost = cut ? `${LOST}${span} here. ${options.sessionFile ? `Those messages stand in ${options.sessionFile}.` : ""}`.trim() : "";
      const { text, shorter } = aged ? takeShorter(answer) : { text: answer, shorter: [] };
      const { changes, body } = ledger ? takeChanges(text, cut) : { changes: [], body: text };
      ledger?.apply(changes, part);
      const whole = (version: string) => [version, lost].filter(Boolean).join("\n\n") || "- none";
      const label = `${index + 1} of ${results.length}, ${span}`;
      if (ordinal === undefined) return { label, text: whole(body) };
      const id = `${ordinal}.${index + 1}`;
      const levels = (aged ? levelsOf(body, shorter) : [body]).map((version, level) => `[Notes ${id} on the ${span}${level > 0 ? ", shortened" : ""}]\n\n${whole(version)}`);
      const note: Kept = { id, from, to, levels };
      written.push(note);
      return { label, text: levels[0] ?? "", note };
    });
    const head = printed();
    room = whole - behindLedger(head, "").length;
    const leftOut = (gone: readonly Kept[]) => {
      const lost = omissions(gone.map(({ levels }) => levels.at(-1)).join("\n"), room / 4);
      return [`- The notes on ${gone.length} older ${gone.length === 1 ? "stretch are" : "stretches are"} left out here for length: ${gone[0]?.id} to ${gone.at(-1)?.id}, messages from ${gone[0]?.from} to ${gone.at(-1)?.to} UTC. They stand in ${file}, in the entries of type "compaction" under details.notes.${options.tool ? ` Call ${options.tool} with such an id to read one.` : ""}`, lost].filter(Boolean).join("\n\n");
    };
    const fits = (items: readonly Item[]) => joinParts(partsOf(items, leftOut).parts).length <= room;
    // The new notes stand whole. Of the earlier parts the newest stay whole too, and the oldest ones share what is left.
    const claim = room - joinParts([]).length - PART_CHARS * (parts.length + notes.length);
    const size = (list: readonly Item[]) => list.reduce((sum, { text }) => sum + text.length, 0);
    const fresh: Item[] = notes.map(({ text, note }) => ({ text, level: 0, ...(note && { note }) }));
    let old: Item[] = aged ? [...aged] : parts.map((text) => ({ text, level: 0 }));
    if (!fits([...old, ...fresh])) {
      let first = old.length;
      let left = claim * (1 - OLD_SHARE) - size(fresh);
      while (first > 1 && (left -= old[first - 1]?.text.length ?? 0) >= 0) first--;
      // Where notes age, a request shortens only a text with no shorter version, once: from then on it has versions as well.
      const oldest = aged ? old.filter(({ note }) => !note) : old.slice(0, first);
      const rest = old.filter((item) => !oldest.includes(item));
      if (oldest.length > 0) {
        const limit = Math.max(claim - size([...rest, ...fresh]), Math.floor(claim * (aged ? OLD_SHARE : LEAST_SHARE)));
        const texts = oldest.map(({ text }) => text);
        // The model can write past its limit, and the parts behind this one have no room to give.
        const text = cutTo(await shorten(texts, head ? [{ label: "the ledger", text: head }, ...notes] : notes, limit), limit, texts.join("\n"));
        const note: Kept | undefined = aged && { id: `${ordinal ?? 0}.0`, from: "the start", to: time(messages[0]), levels: levelsOf(text) };
        if (note) written.unshift(note);
        old = [{ text, level: 0, ...(note && { note }) }, ...rest];
      }
      if (aged) old = age(old, (items) => fits([...items, ...fresh]));
    }
    const laid = partsOf([...old, ...fresh], leftOut);
    let kept = laid.parts;
    if (joinParts(kept).length > room) {
      // Notes that are longer than asked for lose the oldest lines of their longest sections.
      const share = shares(kept.map((text) => text.length), claim);
      kept = kept.map((text, index) => cutTo(text, share[index] ?? 0));
    }
    const body = joinParts(kept);
    const summary = [behindLedger(head, clip(body, room)), lists].filter(Boolean).join("\n\n");
    const details: Details = { readFiles, modifiedFiles, parts: kept, ...(ledger && { ledger: ledger.lines(), closed: ledger.closed() }), ...(ordinal !== undefined && { notes: written, shown: laid.shown }) };
    return { summary, firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore, ...(usage ? { usage } : {}), details };
  } catch (error) {
    failure.abort();
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled([...running]), new Promise((resolve) => { timer = setTimeout(resolve, SETTLE_MS); })]);
    clearTimeout(timer);
    // The handlers of the requests above run ahead of this line, so a stop among them is known here.
    await new Promise((resolve) => setImmediate(resolve));
    throw stop ?? error;
  }
}

/**
 * Pi's split of the touched files, the latest first: a file that was changed counts as modified alone. A file that this span
 * does not touch keeps its place behind the others, in the order of the last compaction.
 */
function filesOf({ read, written, edited }: FileOps, messages: readonly Message[]): Pick<Details, "readFiles" | "modifiedFiles"> {
  const touched = new Set<string>();
  for (const message of [...messages].reverse()) {
    for (const { name, arguments: given } of callsOf(message).reverse()) {
      if (/^(?:read|write|edit)$/.test(name) && typeof given?.path === "string") touched.add(given.path);
    }
  }
  const modified = new Set([...written, ...edited]);
  const latest = (files: ReadonlySet<string>) => [...new Set([...[...touched].filter((file) => files.has(file)), ...files])];
  return { readFiles: latest(read).filter((file) => !modified.has(file)), modifiedFiles: latest(modified) };
}

/** The files that messages touched, as pi collects them. */
export function fileOpsOf(messages: readonly Message[]): FileOps {
  const { read, written, edited } = noFiles();
  const sets = new Map([["read", read], ["write", written], ["edit", edited]]);
  for (const { name, arguments: given } of messages.flatMap(callsOf)) if (typeof given?.path === "string") sets.get(name)?.add(given.path);
  return { read, written, edited };
}

type Call = { name: string; arguments?: Record<string, unknown> };
/** The tool calls of a message, and those that a script made, which pi keeps on the script's result. */
function callsOf(message: Message): Call[] {
  if (message.role === "assistant") return message.content.filter((block) => block.type === "toolCall");
  return message.role === "toolResult" ? [...((message as { nestedCalls?: { calls?: Call[] } }).nestedCalls?.calls ?? [])] : [];
}
