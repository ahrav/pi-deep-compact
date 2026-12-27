/**
 * Writes one checkpoint of a long span. Notes on each segment are written at the same time, each from the messages
 * themselves. Then the notes and the earlier checkpoint are joined into one text of at most `maxChars` characters, and
 * all of it ends inside `timeLimitMs`.
 */
import { normalizeContext, type Usage } from "@earendil-works/pi-ai";
import { compact, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";
import { JOIN_RULES, NOTES, SYSTEM } from "./instructions.ts";
import { clip, GROUPS, joinPlainly, joinPrompt, pick, wordsFor } from "./join.ts";
import { Stopped, type Stream, TooLong } from "./stops.ts";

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
/** The notes on one segment may take this share of the summary's length. */
export const NOTES_SHARE = 0.4;
/** The share of the time limit that the notes may use. The join has the rest. */
const NOTES_TIME = 0.6;
/** The time inside the limit that a request behind its abort and the plain join may use. */
const MARGIN_MS = 3_000;
/** How long a failed compaction waits for its other requests, since one of them can still report a stop. */
const SETTLE_MS = 1_500;
/** The share of the summary that pi's file lists may take. */
const LISTS_SHARE = 0.1;

/** The end of a slice of at most `size` characters from `start` that keeps a surrogate pair whole. */
function sliceEnd(text: string, start: number, size: number): number {
  const end = start + size;
  if (end >= text.length) return text.length;
  const unit = text.charCodeAt(end - 1);
  return unit >= 0xd800 && unit <= 0xdbff ? end - 1 : end;
}

/**
 * Splits each long tool result into messages short enough for pi's serializer to keep whole. Text past
 * TOOL_RESULT_CHARS is replaced by a note of its length.
 */
export function widenToolResults(messages: readonly Message[]): Message[] {
  return messages.flatMap((message): Message[] => {
    if (message.role !== "toolResult") return [message];
    const text = message.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    if (text.length <= PI_TOOL_RESULT_CHARS) return [message];
    const cap = sliceEnd(text, 0, TOOL_RESULT_CHARS);
    const kept = cap < text.length ? `${text.slice(0, cap)}\n[... ${text.length - cap} more characters truncated]` : text;
    const pieces: Message[] = [];
    for (let start = 0, end = 0; start < kept.length; start = end) {
      end = sliceEnd(kept, start, PI_TOOL_RESULT_CHARS);
      pieces.push({ ...message, content: [{ type: "text", text: kept.slice(start, end) }] });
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
export function fileLists({ readFiles, modifiedFiles }: Details, limit: number): string {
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
  /** The checkpoint of the last compaction, without its file lists. */
  earlier?: string;
  /** The session's file, named where a stretch has no notes. */
  sessionFile?: string;
  onProgress?: (done: number, count: number) => void;
}

const time = (message: Message | undefined) => (message?.timestamp ? new Date(message.timestamp).toISOString().slice(0, 16) : "unknown");

/**
 * Summarizes the span of `preparation` and returns pi's compaction result for it. A failure of one request ends the
 * others and rejects. A request that the time limit ends does not: its stretch stands with the notes written by then,
 * and a join that is not finished is made from the notes with no model.
 */
export async function foldCompaction(preparation: Preparation, options: FoldOptions): Promise<Compaction & { details: Details }> {
  const { model, effort, maxChars, focus, earlier = "", onProgress } = options;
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
    const clock = AbortSignal.timeout(Math.max(1, Math.round(until - Date.now())));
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
        stop ??= error;
        failure.abort();
      }
      if (error instanceof Stopped || hard.aborted || !clock.aborted) throw error;
      return { text: "", cut: true };
    } finally {
      running.delete(asked);
    }
  };

  const lines = focus ? `\nThe user also asks: ${focus}` : "";
  const summarizeAt = (level: CompactArgs[6], part: Message[], until: number, limit: number, previousSummary?: string) =>
    ask(until, async (signal) => {
      const instructions = `${NOTES(wordsFor(limit))}${lines}`;
      const result = await compact(
        { ...preparation, messagesToSummarize: part, turnPrefixMessages: [], isSplitTurn: false, previousSummary, fileOps: noFiles() },
        model, undefined, undefined, instructions, signal, level, options.stream, undefined, { enabled: false, maxRetries: 0, baseDelayMs: 0 },
      );
      return { text: result.summary, usage: result.usage };
    });
  /** An answer that reached the output limit gets one more try at half the length and low effort. */
  const summarize = async (part: Message[], until: number, limit: number, previousSummary?: string) => {
    try {
      return await summarizeAt(effort, part, until, limit, previousSummary);
    } catch (error) {
      if (!(error instanceof TooLong)) throw error;
      return await summarizeAt("low", part, until, Math.floor(limit / 2), previousSummary);
    }
  };

  try {
    const { readFiles, modifiedFiles } = filesOf(preparation.fileOps);
    const lists = fileLists({ readFiles, modifiedFiles }, maxChars * LISTS_SHARE);
    const room = maxChars - (lists ? lists.length + 2 : 0);
    const results: { text: string; cut: boolean }[] = [];
    // One request does for a short span, with the earlier checkpoint beside it.
    const alone = segments.length === 1 && earlier.length <= SEGMENT_CHARS;
    const until = alone ? end : Date.now() + (end - Date.now()) * NOTES_TIME;
    let next = 0;
    let done = 0;
    onProgress?.(0, segments.length);
    const worker = async (): Promise<void> => {
      for (let index = next++; index < segments.length; index = next++) {
        results[index] = await summarize(segments[index] ?? [], until, alone ? room : maxChars * NOTES_SHARE, alone ? earlier || undefined : undefined);
        onProgress?.(++done, segments.length);
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL_REQUESTS, segments.length) }, worker));
    if (results.every(({ text }) => !text)) throw new Error("no summary came inside the time limit");

    const notes = results.map(({ text, cut }, index) => {
      const part = segments[index] ?? [];
      const span = `messages from ${time(part[0])} to ${time(part.at(-1))} UTC`;
      const lost = `The time limit ended the notes on the ${span} here. ${options.sessionFile ? `Those messages stand in ${options.sessionFile}.` : ""}`.trim();
      return { label: `${index + 1} of ${results.length}, ${span}`, text: cut ? `${text}\n\n## Critical Context\n- ${lost}`.trim() : text, lost: cut ? lost : "" };
    });
    const lost = notes.map((note) => note.lost).filter(Boolean);
    let body: string;
    if (alone && lost.length === 0) {
      body = notes[0]?.text ?? "";
      const headings = body.split("\n").filter((line) => /^## \S/.test(line)).map((line) => line.trim());
      // A text past the bound loses the oldest lines of each section, so its last sections stay.
      if (body.length > room || new Set(headings).size < headings.length) body = GROUPS.map((group) => joinPlainly([body], group.headings, Math.floor((room - 10) * group.share))).join("\n\n");
    }
    else {
      const all = [...(earlier ? [{ label: "the checkpoint of the time before", text: earlier }] : []), ...notes];
      const claim = room - lost.reduce((sum, line) => sum + line.length + 4, 0) - 4;
      const groups = await Promise.all(
        GROUPS.map(async ({ headings, share }) => {
          const limit = Math.floor(claim * share);
          const plain = () => joinPlainly(all.map(({ text }) => text), headings, limit);
          const joined = (level: CompactArgs[6], length: number) =>
            ask(end, async (signal) => {
              const prompt = joinPrompt(all, headings, length, headings.includes("## Constraints & Preferences") ? `${JOIN_RULES}${lines}\n` : lines);
              const context = normalizeContext({ systemPrompt: SYSTEM, messages: [{ role: "user", content: [{ type: "text", text: prompt }], timestamp: Date.now() }] });
              const reasoning = model.reasoning && level && level !== "off" ? { reasoning: level } : {};
              const answer = await (await options.stream(model, context, { signal, cacheRetention: "none", ...reasoning })).result();
              return { text: answer.content.map((block) => (block.type === "text" ? block.text : "")).join(""), usage: answer.usage };
            });
          try {
            const { text, cut } = await joined(effort, limit).catch((error: unknown) => {
              if (error instanceof TooLong) return joined("low", Math.floor(limit / 2));
              throw error;
            });
            return (cut ? undefined : pick(text, headings)) ?? plain();
          } catch (error) {
            if (error instanceof Stopped || hard.aborted) throw error;
            return plain();
          }
        }),
      );
      body = [...groups, ...lost.map((line) => `- ${line}`)].join("\n\n");
      if (body.length > room) {
        const over = GROUPS.map(({ headings, share }, index) => joinPlainly([groups[index] ?? ""], headings, Math.floor(claim * share)));
        body = [...over, ...lost.map((line) => `- ${line}`)].join("\n\n");
      }
    }
    if (!body.trim()) throw new Error("the model returned an empty summary");
    const summary = [clip(body, room), lists].filter(Boolean).join("\n\n");
    return { summary, firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore, ...(usage ? { usage } : {}), details: { readFiles, modifiedFiles } };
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
function filesOf({ read, written, edited }: FileOps): Details {
  const modified = new Set([...written, ...edited]);
  return { readFiles: [...read].filter((file) => !modified.has(file)).sort(), modifiedFiles: [...modified].sort() };
}
