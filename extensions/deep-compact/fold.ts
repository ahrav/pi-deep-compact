/**
 * Compacts a long span with pi's own `compact()`, one request for each segment. A segment's summary is written
 * once, from the messages themselves, so later compactions do not wear it down.
 */
import type { Usage } from "@earendil-works/pi-ai";
import { compact, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";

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
const RETRY = { enabled: true, maxRetries: 4, baseDelayMs: 2_000 };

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

const PARTS_NOTE = "This summary is in parts, oldest first. Each part covers its own stretch of the work. Where two parts disagree, the later part is current.";

export function joinParts(parts: readonly string[]): string {
  if (parts.length === 1) return parts[0] ?? "";
  return [PARTS_NOTE, ...parts.map((part, index) => `# Part ${index + 1} of ${parts.length}\n\n${part}`)].join("\n\n---\n\n");
}

/** Characters that the parts may take before the oldest are merged: about a tenth of the session's window. */
export function historyLimit(contextWindow: number): number {
  return Math.floor(contextWindow * 0.4);
}

/** How many of the oldest parts to merge so that the rest take at most half of `limit`. 0 while all fit. */
export function partsToMerge(parts: readonly string[], limit: number): number {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  if (total <= limit || parts.length < 2) return 0;
  let kept = 0;
  let first = parts.length;
  while (first > 0 && kept + (parts[first - 1]?.length ?? 0) <= limit / 2) kept += parts[--first]?.length ?? 0;
  return first < 2 ? 2 : first;
}

/** What a compaction of this extension stores beside pi's file lists. */
export interface Details {
  readFiles: string[];
  modifiedFiles: string[];
  parts: string[];
}

export interface FoldOptions {
  model: CompactArgs[1];
  /** Context window of the session that reads the summary, which can be smaller than the summarizer's. */
  sessionWindow: number;
  effort: CompactArgs[6];
  instructions: string;
  stream: NonNullable<CompactArgs[7]>;
  signal?: AbortSignal;
  /** Parts of the earlier compactions, oldest first. */
  earlier?: readonly string[];
  onProgress?: (done: number, count: number) => void;
}

/**
 * Summarizes the span of `preparation` and returns pi's compaction result for it. Every segment is summarized
 * from its own messages, at the same time as the others. The answers stand behind the earlier parts, whose text
 * stays as it is until all parts together pass `historyLimit`.
 */
export async function foldCompaction(preparation: Preparation, options: FoldOptions): Promise<Compaction & { details: Details }> {
  const messages = widenToolResults([...preparation.messagesToSummarize, ...preparation.turnPrefixMessages]);
  const segments = segment(messages, segmentLimit(options.model.contextWindow));
  if (segments.length === 0) throw new Error("there is nothing to summarize");

  // One failed request makes the compaction fail, so it also stops the others.
  const failure = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, failure.signal]) : failure.signal;
  let usage: Usage | undefined;
  const summarize = async (part: Message[], fileOps: FileOps): Promise<Compaction> => {
    signal.throwIfAborted();
    const result = await compact(
      { ...preparation, messagesToSummarize: part, turnPrefixMessages: [], isSplitTurn: false, previousSummary: undefined, fileOps },
      options.model, undefined, undefined, options.instructions, signal, options.effort, options.stream, undefined, RETRY,
    );
    // Pi's compact() returns the partial text of an aborted answer as a summary.
    signal.throwIfAborted();
    if (!splitFileLists(result.summary).body.trim()) throw new Error("the model returned an empty summary");
    usage = addUsage(usage, result.usage);
    return result;
  };

  const results: Compaction[] = [];
  let next = 0;
  let done = 0;
  options.onProgress?.(0, segments.length);
  const worker = async (): Promise<void> => {
    for (let index = next++; index < segments.length; index = next++) {
      const part = segments[index] ?? [];
      // Pi formats the file lists behind the answer that carries the file operations.
      results[index] = await summarize(part, index === segments.length - 1 ? preparation.fileOps : noFiles());
      options.onProgress?.(++done, segments.length);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(PARALLEL_REQUESTS, segments.length) }, worker));
    const last = results[results.length - 1] as Compaction;
    const lists = splitFileLists(last.summary).lists.trim();
    let parts = [...(options.earlier ?? []), ...results.map((result) => splitFileLists(result.summary).body.trim())];
    const merge = partsToMerge(parts, historyLimit(options.sessionWindow));
    if (merge > 0) {
      const merged = await summarize([{ role: "compactionSummary", summary: joinParts(parts.slice(0, merge)), tokensBefore: 0, timestamp: Date.now() }], noFiles());
      parts = [merged.summary.trim(), ...parts.slice(merge)];
    }
    const { readFiles, modifiedFiles } = last.details as Omit<Details, "parts">;
    return { ...last, summary: [joinParts(parts), lists].filter(Boolean).join("\n\n"), usage, details: { readFiles, modifiedFiles, parts } };
  } catch (error) {
    failure.abort();
    throw error;
  }
}
