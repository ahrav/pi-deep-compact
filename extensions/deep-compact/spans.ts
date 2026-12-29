/**
 * The span of a compaction: what of each message reaches the model, how the span is cut into stretches, and which stretches
 * have finished notes from before.
 */
import { createHash } from "node:crypto";
import { type compact, convertToLlm, serializeConversation } from "@earendil-works/pi-coding-agent";

export type Message = Parameters<typeof compact>[0]["messagesToSummarize"][number];

/** Characters that pi's serializer keeps of one tool result message. */
const PI_TOOL_RESULT_CHARS = 2_000;
/** Characters of one tool result that reach the summarizer. */
export const TOOL_RESULT_CHARS = 20_000;
/** Serialized characters of one segment, where the span allows it: about 85k tokens of agent transcript. */
export const SEGMENT_CHARS = 200_000;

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
 * `most` both ends stay. An image, of a tool or of the user, leaves a line that names it.
 */
export function widenToolResults(messages: readonly Message[], most = TOOL_RESULT_CHARS): Message[] {
  return messages.flatMap((message): Message[] => {
    const marked = markImages(message);
    if (marked.role !== "toolResult") return [marked];
    const text = marked.content.map((block) => (block.type === "text" ? block.text : "")).join("");
    if (text.length <= PI_TOOL_RESULT_CHARS) return [marked];
    const kept = bothEnds(text, most);
    const pieces: Message[] = [];
    for (let start = 0, end = 0; start < kept.length; start = end) {
      end = sliceEnd(kept, start, PI_TOOL_RESULT_CHARS);
      pieces.push({ ...marked, content: [{ type: "text", text: kept.slice(start, end) }] });
    }
    return pieces;
  });
}

type SizeOf = (group: readonly Message[]) => number;
const textOf = (messages: readonly Message[]): string => serializeConversation(convertToLlm([...messages]));
const plainSize: SizeOf = (group) => textOf(group).length;

/** The size of a group as the model gets it. Each group is read once, since a cut is tried at several limits. */
export function sizer(): SizeOf {
  const known = new Map<Message | undefined, number>();
  return (group) => {
    const size = known.get(group[0]) ?? textOf(widenToolResults(group)).length;
    known.set(group[0], size);
    return size;
  };
}

/** A copy of a message in which each text of more than `most` characters keeps its two ends. */
const cutTexts = <T>(value: T, most: number): T => {
  if (typeof value === "string") return bothEnds(value, most) as T;
  if (Array.isArray(value)) return value.map((item) => cutTexts(item, most)) as T;
  return typeof value === "object" && value !== null ? (Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cutTexts(item, most)])) as T) : value;
};

/**
 * The messages, as `widenToolResults` gives them, in at most `limit` characters where that is possible: the tool results lose
 * their middle first, and each long text does where that is not enough.
 */
export function shrink(messages: readonly Message[], limit: number): Message[] {
  let cut: Message[] = [];
  for (const every of [false, true]) {
    for (let most = TOOL_RESULT_CHARS / 2; most >= 100; most /= 2) {
      cut = widenToolResults(every ? cutTexts(messages, most) : messages, most);
      if (textOf(cut).length <= limit) return cut;
    }
  }
  return cut;
}

/** The messages in groups: each one with the tool results behind it. */
function groupsOf(messages: readonly Message[]): Message[][] {
  const groups: Message[][] = [];
  for (const message of messages) {
    if (message.role === "toolResult" && groups.length > 0) groups.at(-1)?.push(message);
    else groups.push([message]);
  }
  return groups;
}

const groupSizes = (messages: readonly Message[], sizeOf: SizeOf): number => groupsOf(messages).reduce((sum, group) => sum + sizeOf(group), 0);

/**
 * Cuts messages into chronological segments of at most `limit` serialized characters. A message and the tool
 * results behind it stay together, so a group longer than the limit forms a segment of its own.
 */
export function segment(messages: readonly Message[], limit: number, sizeOf: SizeOf = plainSize): Message[][] {
  const segments: Message[][] = [];
  let current: Message[] = [];
  let size = 0;
  for (const group of groupsOf(messages)) {
    const groupSize = sizeOf(group);
    if (current.length > 0 && size + groupSize > limit) {
      segments.push(current);
      current = [];
      size = 0;
    }
    current.push(...group);
    size += groupSize;
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

/** The characters that leave a segment and its answer inside the summarizer's window. A virtual model can state a window of 0. */
export const windowLimit = (contextWindow: number): number => (contextWindow ? Math.floor(contextWindow * 1.2) : Number.POSITIVE_INFINITY);
export const segmentLimit = (contextWindow: number): number => Math.min(SEGMENT_CHARS, windowLimit(contextWindow));

/** A finished note on `count` messages of a span, from the message `at` on. */
export interface Note {
  at: number;
  count: number;
  /** Names the text of the messages and the form of the note, so that a note is taken for no other text. */
  key: string;
  text: string;
  /** Brings the text of a note that is being written, or undefined where it fails. */
  coming?: Promise<string | undefined>;
}

/** `form` holds all that shapes a note beside its messages. */
export const keyOf = (messages: readonly Message[], form: string): string => createHash("sha256").update(form).update("\0").update(textOf(widenToolResults(messages))).digest("hex");

/** A stretch of the span, with its finished note where one is held. */
export interface Stretch {
  at: number;
  messages: Message[];
  size: number;
  held?: string;
  coming?: Promise<string | undefined>;
}

/**
 * Cuts a span into stretches. One that a held note covers stays as it was. The rest makes at most `most` segments, as even
 * as its groups allow, so that all notes are written at the same time. Only where such a segment would exceed the context window of
 * the summarizer are there more.
 */
export function plan(messages: readonly Message[], held: readonly Note[], { form, contextWindow, most, sizeOf }: { form: string; contextWindow: number; most: number; sizeOf: SizeOf }): Stretch[] {
  const runs: { at: number; messages: Message[]; held?: string; coming?: Promise<string | undefined> }[] = [];
  let next = 0;
  const open = (end: number) => {
    if (end > next) runs.push({ at: next, messages: messages.slice(next, end) });
  };
  for (const { at, count, key, text, coming } of [...held].sort((a, b) => a.at - b.at)) {
    const covered = messages.slice(at, at + count);
    if (at < next || count < 1 || covered.length < count || messages[at + count]?.role === "toolResult" || keyOf(covered, form) !== key) continue;
    open(at);
    runs.push({ at, messages: covered, ...(coming ? { coming } : { held: text }) });
    next = at + count;
  }
  open(messages.length);

  const bare = runs.filter((run) => run.held === undefined && !run.coming);
  const countAt = (limit: number) => bare.reduce((sum, run) => sum + segment(run.messages, limit, sizeOf).length, 0);
  const count = Math.max(bare.length, Math.min(most, countAt(segmentLimit(contextWindow))));
  // The least limit that gives this count makes the longest segment as short as it can be.
  let low = 1;
  let high = Math.min(windowLimit(contextWindow), bare.reduce((sum, run) => sum + groupSizes(run.messages, sizeOf), 1));
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (countAt(middle) <= count) high = middle;
    else low = middle + 1;
  }
  return runs.flatMap(({ at, messages: part, held: text, coming }): Stretch[] => {
    if (coming) return [{ at, messages: part, size: groupSizes(part, sizeOf), coming }];
    if (text !== undefined) return [{ at, messages: part, size: groupSizes(part, sizeOf), held: text }];
    let start = at;
    return segment(part, high, sizeOf).map((cut) => {
      start += cut.length;
      return { at: start - cut.length, messages: cut, size: groupSizes(cut, sizeOf) };
    });
  });
}
