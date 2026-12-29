/**
 * Writes one checkpoint of a long span. Notes on each segment are written at the same time, each from the messages
 * themselves, and they stand whole as the parts of the summary. Parts of earlier compactions stay as they are while all
 * parts fit into `maxChars` characters. Behind that the model shortens the oldest ones. All of it ends inside
 * `timeLimitMs`.
 */
import { randomUUID } from "node:crypto";
import { normalizeContext, type Usage } from "@earendil-works/pi-ai";
import { compact, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { JOIN_RULES, NOTES } from "./instructions.ts";
import { clip, GROUPS, joinPlainly, pick, shares, shortenPrompt, shortenTexts, tidy, wordsFor } from "./join.ts";
import { Barred, Stopped, type Stream, TooLong } from "./stops.ts";

type CompactArgs = Parameters<typeof compact>;
export type Preparation = CompactArgs[0];
export type Compaction = Awaited<ReturnType<typeof compact>>;
type Message = Preparation["messagesToSummarize"][number];
type FileOps = Preparation["fileOps"];

/** Characters that pi's serializer keeps of one tool result message. */
const PI_TOOL_RESULT_CHARS = 2_000;
/** Characters of one tool result that reach the summarizer. */
export const TOOL_RESULT_CHARS = 20_000;
/** Serialized characters of one segment: about 85k tokens of agent transcript. */
export const SEGMENT_CHARS = 200_000;
const PARALLEL_REQUESTS = 8;
/** Characters of the notes on one segment. One request writes them in about 90 seconds at 150 tokens a second. */
const NOTE_CHARS = 50_000;
/** With an earlier checkpoint, the share of the summary's length that all new notes may take. */
export const NEW_SHARE = 0.6;
/** With an earlier checkpoint, the share of the time limit that the notes may use. Its shortening has the rest. */
const NOTES_TIME = 0.6;
/** Pi gives one answer 0.8 of the reserve. This is room for the longest notes and the thinking ahead of them. */
const RESERVE_TOKENS = 50_000;
/** How long the other requests to shorten wait for the first one to begin its answer. From then on the provider's cache holds the text that they share. */
const LEAD_MS = 15_000;
/** The time inside the limit that a request behind its abort and the plain join may use. */
const MARGIN_MS = 3_000;
/** How long a failed compaction waits for its other requests, since one of them can still report a stop. */
const SETTLE_MS = 1_500;
const rank = (stop: Stopped) => (stop instanceof Barred ? 0 : ["again", "doubt", "closed"].indexOf(stop.kind) + 1);
/** The share of the summary that pi's file lists may take. */
const LISTS_SHARE = 0.1;

/**
 * The end of a slice of at most `size` characters from `start`: behind the last line end in its second half, else behind the
 * last space there. A slice with neither takes its full size and keeps a surrogate pair whole.
 */
function sliceEnd(text: string, start: number, size: number): number {
  const end = start + size;
  if (end >= text.length) return text.length;
  for (const mark of ["\n", " "]) {
    const at = text.lastIndexOf(mark, end - 1);
    if (at >= start + size / 2) return at + 1;
  }
  const unit = text.charCodeAt(end - 1);
  return unit >= 0xd800 && unit <= 0xdbff ? end - 1 : end;
}

/** Both ends of a text of more than `most` characters, with a line between them that says how much is left out. An error stands at the end as a rule. */
function bothEnds(text: string, most: number): string {
  if (text.length <= most) return text;
  const half = Math.floor(most / 2);
  const head = text.slice(0, sliceEnd(text, 0, half));
  let from = text.length - half;
  const starts = ["\n", " "].map((mark) => text.indexOf(mark, from - 1) + 1);
  const start = starts.find((at) => at > 0 && at <= from + half / 2);
  const unit = text.charCodeAt(from);
  from = start ?? (unit >= 0xdc00 && unit <= 0xdfff ? from + 1 : from);
  return `${head}${head.endsWith("\n") ? "" : "\n"}[... ${from - head.length} characters left out here ...]\n${text.slice(from)}`;
}

/** The message with a line of text in the place of each image, since pi's serializer passes images over. */
function markImages(message: Message): Message {
  if (!("content" in message) || !Array.isArray(message.content)) return message;
  const content: readonly { type: string; mimeType?: string }[] = message.content;
  if (!content.some(({ type }) => type === "image")) return message;
  return { ...message, content: content.map((block) => (block.type === "image" ? { type: "text", text: `\n[An image stands here (${block.mimeType ?? "unknown type"}). Its content is not in this text.]\n` } : block)) } as Message;
}

/**
 * Splits each long tool result into messages short enough for pi's serializer to keep whole. Of a result longer than
 * TOOL_RESULT_CHARS both ends stay. An image, of a tool or of the user, leaves a line that names it.
 */
export function widenToolResults(messages: readonly Message[]): Message[] {
  return messages.flatMap((message): Message[] => {
    const marked = markImages(message);
    if (marked.role !== "toolResult") return [marked];
    const text = marked.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    if (text.length <= PI_TOOL_RESULT_CHARS) return [marked];
    const kept = bothEnds(text, TOOL_RESULT_CHARS);
    const pieces: Message[] = [];
    for (let start = 0, end = 0; start < kept.length; start = end) {
      end = sliceEnd(kept, start, PI_TOOL_RESULT_CHARS);
      pieces.push({ ...marked, content: [{ type: "text", text: kept.slice(start, end) }] });
    }
    return pieces;
  });
}

/**
 * Cuts messages into chronological segments of at most `limit` serialized characters. A message and the tool
 * results behind it stay together, so a group longer than the limit forms a segment of its own.
 */
export function segment(messages: readonly Message[], limit: number): Message[][] {
  const segments: Message[][] = [];
  let current: Message[] = [];
  let size = 0;
  let start = 0;
  while (start < messages.length) {
    let end = start + 1;
    while (messages[end]?.role === "toolResult") end++;
    const group = messages.slice(start, end);
    const groupSize = serializeConversation(convertToLlm(group)).length;
    if (current.length > 0 && size + groupSize > limit) {
      segments.push(current);
      current = [];
      size = 0;
    }
    current.push(...group);
    size += groupSize;
    start = end;
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

/** Keeps a segment and its answer inside the summarizer's window. A virtual model can state a window of 0. */
export function segmentLimit(contextWindow: number): number {
  return !contextWindow ? SEGMENT_CHARS : Math.min(SEGMENT_CHARS, Math.floor(contextWindow * 1.2));
}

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

/** Pi's file lists in at most `limit` characters. Modified files come first in the claim on the room. */
export function fileLists({ readFiles, modifiedFiles }: Omit<Details, "parts">, limit: number): string {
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

/** What a compaction of this extension stores: pi's file lists, whole. */
export interface Details {
  readFiles: string[];
  modifiedFiles: string[];
  /** The parts of the summary, oldest first. */
  parts: string[];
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
  onProgress?: (done: number, count: number) => void;
}

const time = (message: Message | undefined) => (message?.timestamp ? new Date(message.timestamp).toISOString().slice(0, 16) : "unknown");

/**
 * Summarizes the span of `preparation` and returns pi's compaction result for it. A failure of one request ends the
 * others and rejects. A request that the time limit ends does not: its stretch stands with the notes written by then,
 * and an earlier checkpoint that is not shortened in time loses its oldest lines.
 */
export async function foldCompaction(preparation: Preparation, options: FoldOptions): Promise<Compaction & { details: Details }> {
  const { model, effort, maxChars, focus, onProgress } = options;
  const parts = options.earlier ?? [];
  const earlier = parts.length > 0;
  const end = Date.now() + options.timeLimitMs - MARGIN_MS;
  const messages = widenToolResults([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]);
  const segments = segment(messages, segmentLimit(model.contextWindow));
  if (segments.length === 0) throw new Error("there is nothing to summarize");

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
  const summarizeAt = (level: CompactArgs[6], part: Message[], until: number, limit: number) =>
    ask(until, async (signal) => {
      const instructions = `${NOTES(wordsFor(limit))}${lines}`;
      const result = await compact(
        { ...preparation, settings: { ...preparation.settings, reserveTokens: Math.max(preparation.settings.reserveTokens, RESERVE_TOKENS) }, messagesToSummarize: part, turnPrefixMessages: [], isSplitTurn: false, previousSummary: undefined, fileOps: noFiles() },
        model, undefined, undefined, instructions, signal, level, options.stream, undefined, { enabled: false, maxRetries: 0, baseDelayMs: 0 },
      );
      return { text: result.summary, usage: result.usage };
    });
  /** An answer that reached the output limit gets one more try at half the length and low effort. */
  const summarize = async (part: Message[], until: number, limit: number) => {
    try {
      return await summarizeAt(effort, part, until, limit);
    } catch (error) {
      if (!(error instanceof TooLong)) throw error;
      return await summarizeAt("low", part, until, Math.floor(limit / 2));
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
    const { readFiles, modifiedFiles } = filesOf(preparation.fileOps);
    const lists = fileLists({ readFiles, modifiedFiles }, maxChars * LISTS_SHARE);
    const room = maxChars - (lists ? lists.length + 2 : 0);
    const results: { text: string; cut: boolean }[] = [];
    const until = earlier ? Date.now() + (end - Date.now()) * NOTES_TIME : end;
    const length = Math.min(NOTE_CHARS, Math.floor((room * (earlier ? NEW_SHARE : 1)) / segments.length));
    let next = 0;
    let done = 0;
    onProgress?.(0, segments.length);
    const worker = async (): Promise<void> => {
      for (let index = next++; index < segments.length; index = next++) {
        results[index] = await summarize(segments[index] ?? [], until, length);
        onProgress?.(++done, segments.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_REQUESTS, segments.length) }, worker));
    if (results.every(({ text }) => !text)) throw new Error("no summary came inside the time limit");

    const notes = results.map(({ text, cut }, index) => {
      const part = segments[index] ?? [];
      const span = `messages from ${time(part[0])} to ${time(part.at(-1))} UTC`;
      const lost = `${LOST}${span} here. ${options.sessionFile ? `Those messages stand in ${options.sessionFile}.` : ""}`.trim();
      return { label: `${index + 1} of ${results.length}, ${span}`, text: [text, cut ? lost : ""].filter(Boolean).join("\n\n") };
    });
    // The new notes stand whole. Of the earlier parts the newest stay whole too, and the oldest ones share what is left.
    const claim = room - joinParts([]).length - PART_CHARS * (parts.length + notes.length);
    const size = (list: readonly string[]) => list.reduce((sum, text) => sum + text.length, 0);
    const fresh = notes.map(({ text }) => text);
    let kept = [...parts, ...fresh];
    if (joinParts(kept).length > room) {
      let first = parts.length;
      let left = claim * (1 - OLD_SHARE) - size(fresh);
      while (first > 1 && (left -= parts[first - 1]?.length ?? 0) >= 0) first--;
      const rest = [...parts.slice(first), ...fresh];
      if (first > 0) {
        const oldest = parts.slice(0, first);
        const limit = Math.max(claim - size(rest), Math.floor(claim * LEAST_SHARE));
        // The model can write past its limit, and the parts behind this one have no room to give.
        kept = [cutTo(await shorten(oldest, notes, limit), limit, oldest.join("\n")), ...rest];
      }
      // Notes that are longer than asked for lose the oldest lines of their longest sections.
      const share = shares(kept.map((text) => text.length), claim);
      kept = kept.map((text, index) => cutTo(text, share[index] ?? 0));
    }
    const body = joinParts(kept);
    const summary = [clip(body, room), lists].filter(Boolean).join("\n\n");
    return { summary, firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore, ...(usage ? { usage } : {}), details: { readFiles, modifiedFiles, parts: kept } };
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

/** Pi's split of the touched files: a file that was changed counts as modified alone. */
function filesOf({ read, written, edited }: FileOps): Omit<Details, "parts"> {
  const modified = new Set([...written, ...edited]);
  return { readFiles: [...read].filter((file) => !modified.has(file)).sort(), modifiedFiles: [...modified].sort() };
}
