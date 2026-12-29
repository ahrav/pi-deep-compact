/**
 * Works ahead of a compaction. From half of pi's threshold on, each stretch that is complete gets its notes while the agent
 * goes on. Close to the threshold the whole summary is written the same way, and the end of a turn puts it in place. The
 * requests stand behind the agent's own conversation, which the provider's cache holds.
 */
import { getCurrentSystemMessage, getCurrentSystemPrompt, type Message as Words, type Model, normalizeContext } from "@earendil-works/pi-ai";
import { buildSessionProjection, type ContextUsage, estimateTokens, type ExtensionAPI, type ExtensionContext, findCutPoint, getAgentDir, type ProjectedSessionEntry, type SessionBeforeCompactEvent, type SessionEntry, SettingsManager, type TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { type Compaction, type FoldOptions, fileOpsOf, type Live, NEW_SHARE, type Preparation } from "./fold.ts";
import { type Gate, heldOn, NOTE_ENTRY, openGate } from "./gate.ts";
import { LIVE } from "./instructions.ts";
import { keyOf, type Message, type Note, segment, segmentLimit, sizer } from "./spans.ts";
import { Stopped, sender } from "./stops.ts";

/** The share of pi's threshold at which the notes begin. A session that ends ahead of it pays for none. */
const START_SHARE = 0.5;
/** Tokens ahead of the threshold at which the whole summary begins, so that the agent does not wait for it. */
const LEAD_TOKENS = 60_000;
/** The same as a share of the threshold, for a small window. */
const LEAD_SHARE = 0.25;
/** The share of the threshold that the messages behind a ready summary may take. Past it a new summary frees more room. */
const TAIL_SHARE = 0.4;
/** A provider keeps an entry of its cache for five minutes behind its last use. */
const CACHE_MS = 270_000;
const MOST_FAILURES = 2;
const SEGMENT_TOKENS = 85_000;
const MOST_SEGMENTS = 8;
/** Characters of the first and of the last words that name a stretch. */
const EDGE_CHARS = 400;

type Span = Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries">;

export interface Writer {
  model: Model<any> | undefined;
  /** Characters of the whole summary. */
  maxChars: number;
  /** All that shapes a note beside its messages. */
  form: string;
  /** What a fold of one stretch by itself takes in the place of the earlier summary. */
  alone: Partial<FoldOptions>;
}

export interface Host {
  /** True where another extension writes the summaries of this session. */
  elsewhere: (ctx: ExtensionContext) => boolean;
  writer: (ctx: ExtensionContext) => Writer;
  compose: (span: Span, ctx: ExtensionContext, gate: Gate, more: Partial<FoldOptions>, beside: boolean) => Promise<Compaction | undefined>;
}

/** The part of a payload that a provider's cache reads ahead of the messages. */
const HEAD = ["model", "modelId", "system", "systemInstruction", "instructions", "tools", "toolConfig", "tool_choice", "thinking", "output_config", "reasoning", "additionalModelRequestFields"];
const LISTS = ["messages", "input", "contents"];
/** A value as text, without the marks that name a place for the cache. */
const bare = (value: unknown): string =>
  JSON.stringify(value, (key, item) => {
    if (key === "cache_control") return undefined;
    if (key === "content" && typeof item === "string") return [{ type: "text", text: item }];
    // The bytes of an image. As JSON each of them would be a field of its own.
    if (item instanceof Uint8Array) return Buffer.from(item.buffer, item.byteOffset, item.byteLength).toString("base64");
    return Array.isArray(item) ? item.filter((each) => typeof each !== "object" || each === null || !("cachePoint" in each)) : item;
  }) ?? "";

/** True where a payload begins with all of an earlier one, so that the cache of the earlier one serves it. */
export function extendsPayload(payload: unknown, earlier: unknown): boolean {
  if (typeof payload !== "object" || payload === null || typeof earlier !== "object" || earlier === null) return false;
  const [now, before] = [payload as Record<string, unknown>, earlier as Record<string, unknown>];
  const list = LISTS.find((name) => Array.isArray(before[name]) && Array.isArray(now[name]));
  if (!list || HEAD.some((name) => bare(now[name]) !== bare(before[name]))) return false;
  const [messages, held] = [now[list] as unknown[], before[list] as unknown[]];
  // The last message is the request for notes. The agent can have gone on since, and then the earlier payload is the longer one.
  return held.length > 0 && messages.slice(0, -1).every((message, index) => index >= held.length || bare(message) === bare(held[index])) && messages.length > 1;
}

const wordsOf = (message: Message): string => {
  if (!("content" in message)) return "";
  if (typeof message.content === "string") return message.content;
  return message.content.map((block) => (block.type === "text" ? block.text : block.type === "toolCall" ? `${block.name} ${JSON.stringify(block.arguments)}` : "")).filter(Boolean).join("\n");
};

/** The messages behind the last compaction up to pi's next cut, and the entry that a compaction would keep first. */
export function spanOf(entries: readonly ProjectedSessionEntry[], keepRecentTokens: number): { messages: Message[]; firstKeptEntryId: string } | undefined {
  const start = entries.findIndex(({ sourceEntry, messages }) => sourceEntry.type === "compaction" && messages.length > 0) + 1;
  const sources = entries.map(({ sourceEntry }) => sourceEntry);
  const cut = findCutPoint(sources, start, sources.length, keepRecentTokens).firstKeptEntryIndex;
  const id = sources[cut]?.id;
  return id === undefined ? undefined : { messages: messagesOf(entries.slice(start, cut)), firstKeptEntryId: id };
}
// The prompt and the tools are no part of the conversation.
const messagesOf = (entries: readonly ProjectedSessionEntry[]): Message[] => entries.flatMap(({ sourceEntry, messages }) => (sourceEntry.type === "compaction" ? [] : messages.filter(({ role }) => (role as string) !== "system")));

interface Whole {
  firstKeptEntryId: string;
  /** Names the text of the span. */
  key: string;
  threshold: number;
  stop: AbortController;
  result: Promise<Compaction | undefined>;
  /** The summary, from the moment it is ready. */
  ready?: Compaction;
}

export function workAhead(pi: ExtensionAPI, host: Host) {
  const running = new Map<string, Note & { stop: AbortController }>();
  const failures = new Map<string, number>();
  let whole: Whole | undefined;
  let payload: unknown;
  let sentAt = 0;
  let opening = false;
  /** Counts up where all work ends, so that work which was about to begin sees it. */
  let era = 0;

  const paid = (ctx: { provider: string; model: string }, out: Compaction | undefined) => {
    if (!out?.usage) return;
    try {
      pi.appendUsage({ kind: "deep-compact", ...ctx, usage: out.usage, note: "notes ahead of a compaction" });
    } catch {
      // The session was replaced meanwhile, or pi has no such record. The notes count without it.
    }
  };
  const stopWhole = () => {
    whole?.stop.abort();
    whole = undefined;
  };
  const stop = () => {
    era++;
    stopWhole();
    for (const { stop: controller } of running.values()) controller.abort();
    running.clear();
    failures.clear();
  };

  /** Asks for the notes on a stretch behind the agent's conversation as it stood at the end of a turn. */
  const liveOf = (event: TurnEndEvent, ctx: ExtensionContext, gate: Gate, settings: SettingsManager): Live | undefined => {
    const model = ctx.model;
    if (!model) return undefined;
    const said = event.context.llmMessages;
    const forced = ctx.getSystemPrompt();
    const reasoning = pi.getThinkingLevel();
    const sessionId = ctx.sessionManager.getSessionId();
    const registry = ctx.modelRegistry;
    const thinkingBudgets = settings.getThinkingBudgets();
    const send = sender({ stream: (requested, context, options) => registry.streamSimple(requested, context, options), stay: gate.stay, bar: gate.bar, beside: true, inTurn: true });
    // An extension can replace the prompt for a run. The session keeps the one from before, and the payload tells which was sent.
    const head = getCurrentSystemMessage(said);
    const replaced: Words[] = [{ role: "system", content: forced, ...(head?.toolsAdded && { toolsAdded: head.toolsAdded }), timestamp: head?.timestamp ?? 0 }, ...said.filter(({ role }) => role !== "system")];
    const forms = getCurrentSystemPrompt(said) === forced ? [said] : [said, replaced];
    return async (stretch, instructions, signal) => {
      const words = stretch.map(wordsOf).filter(Boolean).join("\n");
      const prompt: Words = { role: "user", content: [{ type: "text", text: LIVE(words.slice(0, EDGE_CHARS), words.slice(-EDGE_CHARS), instructions) }], timestamp: Date.now() };
      for (const messages of forms) {
        // Without the cache each stretch would pay for the whole conversation, so the request goes only where the cache serves it.
        if (payload === undefined || Date.now() - sentAt > CACHE_MS) return undefined;
        let missed = false;
        const onPayload = (sent: unknown) => {
          missed = !extendsPayload(sent, payload);
          if (missed) throw new Error("the provider's cache does not hold this conversation");
        };
        try {
          const options = { signal, sessionId, disableContinuation: true, onPayload, ...(thinkingBudgets && { thinkingBudgets }), ...(reasoning !== "off" && { reasoning }) };
          const answer = await (await send(model, normalizeContext({ messages: [...messages, prompt] }), options)).result();
          const text = answer.content.map((block) => (block.type === "text" ? block.text : "")).join("");
          const notes = answer.stopReason === "aborted" || (/^#/m.test(text) && !answer.content.some(({ type }) => type === "toolCall"));
          return { text: notes ? text : "", usage: answer.usage };
        } catch (error) {
          if (!missed) throw error;
        }
      }
      return undefined;
    };
  };

  /** True where the ready summary still stands for the conversation ahead of its cut, and what is behind the cut is short enough. */
  const stands = ({ firstKeptEntryId, key, threshold }: Whole, entries: readonly ProjectedSessionEntry[]): boolean => {
    const start = entries.findIndex(({ sourceEntry, messages }) => sourceEntry.type === "compaction" && messages.length > 0) + 1;
    const cut = entries.findIndex(({ sourceEntry }) => sourceEntry.id === firstKeptEntryId);
    if (cut < start || keyOf(messagesOf(entries.slice(start, cut)), "") !== key) return false;
    return messagesOf(entries.slice(cut)).reduce((sum, message) => sum + estimateTokens(message), 0) <= threshold * TAIL_SHARE;
  };

  const begin = async (event: TurnEndEvent, ctx: ExtensionContext, settings: SettingsManager, { tokens, threshold, keepRecentTokens }: { tokens: number; threshold: number; keepRecentTokens: number }) => {
    const writer = host.writer(ctx);
    const span = spanOf(event.context.contextEntries, keepRecentTokens);
    if (!writer.model || !span) return;
    const of = { provider: writer.model.provider, model: writer.model.id };
    const branch: SessionEntry[] = ctx.sessionManager.getBranch();
    const held = heldOn(branch);
    // The last segment still grows. The ones ahead of it stay as they are, however long the session gets.
    let at = 0;
    const complete = segment(span.messages, segmentLimit(writer.model.contextWindow), sizer()).map((messages) => ({ at: (at += messages.length) - messages.length, messages })).slice(0, -1);
    const missing = complete.map((part) => ({ ...part, key: keyOf(part.messages, writer.form) })).filter(({ key }) => !running.has(key) && !held.some((note) => note.key === key) && (failures.get(key) ?? 0) < MOST_FAILURES);
    const near = !whole && span.messages.length > 0 && tokens >= threshold - Math.min(LEAD_TOKENS, threshold * LEAD_SHARE) && (failures.get("") ?? 0) < MOST_FAILURES;
    if (missing.length === 0 && !near) return;
    const now = era;
    const gate = await openGate(pi, ctx, branch, { tokens, patient: true });
    if (gate.refusal !== undefined || now !== era) return;

    const summary = event.context.contextEntries.find(({ sourceEntry, messages }) => sourceEntry.type === "compaction" && messages.length > 0)?.sourceEntry;
    const preparation: Preparation = {
      firstKeptEntryId: span.firstKeptEntryId, messagesToSummarize: span.messages, turnPrefixMessages: [], isSplitTurn: false, tokensBefore: tokens,
      previousSummary: summary?.type === "compaction" ? summary.summary : undefined, fileOps: fileOpsOf(span.messages), settings: settings.getCompactionSettings(ctx.model),
    };
    const own = writer.model === ctx.model;
    const live = own ? liveOf(event, ctx, gate, settings) : undefined;
    const save = (note: Note) => {
      try {
        pi.appendEntry(NOTE_ENTRY, note);
      } catch {
        // The session was replaced meanwhile, and its file keeps no note of this one.
      }
    };
    /** What a failure leaves: a stop its mark, and any other one a count, so that the same text is not asked for without end. */
    const fail = (error: unknown, key: string, cancelled: boolean) => {
      if (!cancelled) failures.set(key, (failures.get(key) ?? 0) + 1);
      if (!(error instanceof Stopped)) return;
      gate.leave(error, { cancelled });
      stop();
    };

    const expected = Math.min(MOST_SEGMENTS, Math.max(1, Math.ceil(threshold / SEGMENT_TOKENS)));
    for (const { at: place, messages, key } of missing) {
      const controller = new AbortController();
      const write = async (): Promise<string | undefined> => {
        let found: Note | undefined;
        try {
          const out = await host.compose({ preparation: { ...preparation, messagesToSummarize: messages, fileOps: fileOpsOf([]) }, branchEntries: branch }, ctx, gate, {
            ...writer.alone, live, noteChars: Math.floor((writer.maxChars * (summary ? NEW_SHARE : 1)) / expected), signal: controller.signal, onNote: (note) => { found = { ...note, at: place }; },
          }, true);
          paid(of, out);
          if (found) save(found);
        } catch (error) {
          fail(error, key, controller.signal.aborted);
        }
        running.delete(key);
        return found?.text;
      };
      running.set(key, { at: place, count: messages.length, key, text: "", coming: write(), stop: controller });
    }
    if (!near) return;
    const controller = new AbortController();
    const job: Whole = {
      firstKeptEntryId: span.firstKeptEntryId, key: keyOf(span.messages, ""), threshold, stop: controller,
      result: host.compose({ preparation, branchEntries: branch }, ctx, gate, { live, held: [...held, ...running.values()], onNote: save, signal: controller.signal }, true).then(
        (out) => {
          // One that is not wanted any more has its cost all the same.
          if (controller.signal.aborted) paid(of, out);
          else if (out) job.ready = out;
          return out;
        },
        (error: unknown) => {
          if (whole === job) whole = undefined;
          fail(error, "", controller.signal.aborted);
          return undefined;
        },
      ),
    };
    whole = job;
  };

  const onTurnEnd = (event: TurnEndEvent, ctx: ExtensionContext) => {
    if (event.outcome === "aborted") return stop();
    if (event.outcome !== "completed" || host.elsewhere(ctx)) return undefined;
    const usage: ContextUsage | undefined = ctx.getContextUsage();
    if (!usage?.tokens || !ctx.model) return undefined;
    const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
    const { enabled, reserveTokens, keepRecentTokens } = settings.getCompactionSettings(ctx.model);
    const threshold = usage.contextWindow - reserveTokens;
    if (!enabled || usage.tokens < threshold * START_SHARE) return undefined;
    if (whole?.ready && !event.entries.some(({ type }) => type === "compaction")) {
      const { ready, firstKeptEntryId } = whole;
      const good = stands(whole, event.context.contextEntries);
      const of = host.writer(ctx).model;
      stop();
      if (good) {
        const { summary, details, usage: cost } = ready;
        ctx.ui.notify("deep-compact: the summary was ready ahead of time and is in place.", "info");
        return { entries: [...event.entries, { type: "compaction" as const, summary, firstKeptEntryId, details, ...(cost && { usage: cost }) }] };
      }
      if (of) paid({ provider: of.provider, model: of.id }, ready);
    }
    if (opening) return undefined;
    opening = true;
    // The agent goes on meanwhile. What fails here is tried again behind a later turn, or by the compaction itself.
    void begin(event, ctx, settings, { tokens: usage.tokens, threshold, keepRecentTokens }).catch(() => {}).finally(() => { opening = false; });
    return undefined;
  };

  // Each turn of the agent leaves its conversation in the provider's cache, with this payload.
  pi.on("before_provider_request", (event) => {
    payload = event.payload;
    sentAt = Date.now();
  });
  pi.on("turn_end", (event, ctx) => onTurnEnd(event, ctx));
  pi.on("agent_settled", (event) => { if (event.aborted) stop(); });
  for (const name of ["session_compact", "session_tree", "session_shutdown"] as const) pi.on(name as "session_compact", () => stop());

  return {
    /** The notes that are being written, for a compaction that cannot wait for the end of a turn. */
    coming: (): Note[] => [...running.values()],
    /** The summary that is ready or on its way, where it stands for this compaction. A compaction by hand has its own cut and words. */
    take: async ({ reason, signal, branchEntries }: Pick<SessionBeforeCompactEvent, "reason" | "signal" | "branchEntries">, onWait: () => void): Promise<Compaction | undefined> => {
      const job = whole;
      if (!job || reason === "manual") {
        stopWhole();
        return undefined;
      }
      if (!job.ready) onWait();
      const gone = new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      const out = signal.aborted ? undefined : await Promise.race([job.result, gone]);
      if (signal.aborted) stop();
      const good = out && stands(job, buildSessionProjection([...branchEntries]).entries);
      if (whole === job) whole = undefined;
      return good ? { ...out, firstKeptEntryId: job.firstKeptEntryId } : undefined;
    },
    stop,
  };
}
