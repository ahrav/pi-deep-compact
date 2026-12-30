/**
 * Writes the summary while the agent works. Shortly ahead of pi's threshold the notes on each stretch are written behind the
 * agent's own conversation, which the provider's cache holds. The end of a turn puts the finished summary in place.
 */
import { getCurrentSystemMessage, getCurrentSystemPrompt, type Message as Words, type Model, normalizeContext } from "@earendil-works/pi-ai";
import { buildSessionProjection, type ContextUsage, estimateTokens, type ExtensionAPI, type ExtensionContext, findCutPoint, getAgentDir, type ProjectedSessionEntry, type SessionBeforeCompactEvent, type SessionEntry, SettingsManager, type TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { type Fence, fence } from "./fence.ts";
import { type Compaction, type FoldOptions, fileOpsOf, type Live, type Preparation } from "./fold.ts";
import { backwards, type Gate, heldOn, openGate } from "./gate.ts";
import { LIVE } from "./instructions.ts";
import { keyOf, type Message, type Note } from "./spans.ts";
import { Barred, Stopped, sender } from "./stops.ts";

/**
 * Tokens ahead of the threshold at which the work begins. Coding sessions grew by 11,000 tokens at the median in the four minutes
 * that a summary may take, and by 22,000 in one of ten. An earlier begin pays for notes of sessions that end ahead of the threshold.
 */
const LEAD_TOKENS = 40_000;
/** The same as a share of the threshold, for a small window. */
const LEAD_SHARE = 0.25;
/** The share of the threshold that the messages behind a ready summary may take. Past it a new summary frees more room. */
const TAIL_SHARE = 0.4;
/** A provider keeps an entry of its cache for five minutes behind its last use. */
const CACHE_MS = 270_000;
const MOST_FAILURES = 2;
/** The share of the agent's own input that has to come from the cache, or go into it. */
const CACHED_SHARE = 0.5;
/** Characters of the first and of the last words that name a stretch. */
const EDGE_CHARS = 400;

type Span = Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries">;

export interface Host {
  /** True where another extension writes the summaries of this session. */
  elsewhere: (ctx: ExtensionContext) => boolean;
  /** The model that writes the summary. */
  writer: (ctx: ExtensionContext) => Model<any> | undefined;
  compose: (span: Span, ctx: ExtensionContext, gate: Gate, more: Partial<FoldOptions>, beside: Fence) => Promise<Compaction | undefined>;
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

/** True where the agent's own turn used the cache. On a provider with none, each stretch would pay for the whole conversation. */
function caches(message: TurnEndEvent["message"]): boolean {
  if (message.role !== "assistant") return false;
  const { input, cacheRead, cacheWrite } = message.usage;
  return cacheRead + cacheWrite > 0 && cacheRead + cacheWrite >= (input + cacheRead + cacheWrite) * CACHED_SHARE;
}

interface Job {
  firstKeptEntryId: string;
  /** Names the text of the span. */
  key: string;
  threshold: number;
  of: { provider: string; model: string };
  stop: AbortController;
  gate: Gate;
  result: Promise<Compaction | undefined>;
  /** The summary, from the moment it is ready. */
  ready?: Compaction;
}

export function workAhead(pi: ExtensionAPI, host: Host) {
  let job: Job | undefined;
  /** The finished notes since the last compaction. A summary that is not used leaves them to the next one. */
  let notes: Note[] = [];
  let failures = 0;
  let payload: unknown;
  let sentAt = 0;
  let opening = false;
  const agent = fence();
  /** The last answer of the agent as its request went out. */
  let answered: string | undefined;
  const lastAnswer = (ctx: ExtensionContext): string | undefined => {
    for (const entry of backwards(ctx.sessionManager)) if (entry.type === "message" && entry.message.role === "assistant") return entry.id;
    return undefined;
  };
  /** Counts up where all work ends, so that work which was about to begin sees it. */
  let era = 0;

  /** Records the cost of a summary that is not used. One that is used has it in its entry. */
  const paid = (of: Job["of"], out: Compaction | undefined) => {
    if (!out?.usage) return;
    try {
      pi.appendUsage({ kind: "deep-compact", ...of, usage: out.usage, note: "a summary ahead of a compaction that was not used" });
    } catch {
      // The session was replaced meanwhile, or pi has no such record. The session goes on without it.
    }
  };
  const drop = () => {
    job?.stop.abort();
    job = undefined;
  };
  const stop = () => {
    era++;
    drop();
  };
  /** Ends the work where the provider stopped the last turn or a summary of the session: the requests that are out, and a summary that is ready. */
  const ended = (own: Job): boolean => {
    if (own.gate.barred() === undefined) return false;
    paid(own.of, own.ready);
    stop();
    return true;
  };
  /** The next stretch of the session has notes and failures of its own. */
  const reset = () => {
    stop();
    notes = [];
    failures = 0;
  };

  /** Asks for the notes on a stretch behind the agent's conversation as it stood at the end of a turn. */
  const liveOf = (event: TurnEndEvent, ctx: ExtensionContext, gate: Gate, settings: SettingsManager): Live | undefined => {
    const model = ctx.model;
    if (!model || !caches(event.message)) return undefined;
    const said = event.context.llmMessages;
    const forced = ctx.getSystemPrompt();
    const reasoning = pi.getThinkingLevel();
    const sessionId = ctx.sessionManager.getSessionId();
    const registry = ctx.modelRegistry;
    const thinkingBudgets = settings.getThinkingBudgets();
    const send = sender({ stream: (requested, context, options) => registry.streamSimple(requested, context, options), stay: gate.stay, bar: gate.bar, beside: agent });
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
  const stands = ({ firstKeptEntryId, key, threshold }: Job, entries: readonly ProjectedSessionEntry[]): boolean => {
    const start = entries.findIndex(({ sourceEntry, messages }) => sourceEntry.type === "compaction" && messages.length > 0) + 1;
    const cut = entries.findIndex(({ sourceEntry }) => sourceEntry.id === firstKeptEntryId);
    if (cut < start || keyOf(messagesOf(entries.slice(start, cut)), "") !== key) return false;
    return messagesOf(entries.slice(cut)).reduce((sum, message) => sum + estimateTokens(message), 0) <= threshold * TAIL_SHARE;
  };

  const begin = async (event: TurnEndEvent, ctx: ExtensionContext, settings: SettingsManager, { tokens, threshold, keepRecentTokens }: { tokens: number; threshold: number; keepRecentTokens: number }) => {
    const model = host.writer(ctx);
    const span = spanOf(event.context.contextEntries, keepRecentTokens);
    if (!model || !span || span.messages.length === 0) return;
    // A reload meanwhile takes `ctx` away, and the session stays the same.
    const { sessionManager } = ctx;
    const branch: SessionEntry[] = sessionManager.getBranch();
    const now = era;
    const gate = await openGate(pi, ctx, branch, { tokens, patient: true, turns: () => backwards(sessionManager) });
    if (gate.refusal !== undefined || now !== era) return;

    const summary = event.context.contextEntries.find(({ sourceEntry, messages }) => sourceEntry.type === "compaction" && messages.length > 0)?.sourceEntry;
    const preparation: Preparation = {
      firstKeptEntryId: span.firstKeptEntryId, messagesToSummarize: span.messages, turnPrefixMessages: [], isSplitTurn: false, tokensBefore: tokens,
      previousSummary: summary?.type === "compaction" ? summary.summary : undefined, fileOps: fileOpsOf(span.messages), settings: settings.getCompactionSettings(ctx.model),
    };
    const live = model === ctx.model ? liveOf(event, ctx, gate, settings) : undefined;
    const controller = new AbortController();
    // A note that comes behind the next compaction goes into this list and not into the new one.
    const found = notes;
    const own: Job = {
      firstKeptEntryId: span.firstKeptEntryId, key: keyOf(span.messages, ""), threshold, of: { provider: model.provider, model: model.id }, stop: controller, gate,
      result: host.compose({ preparation, branchEntries: branch }, ctx, gate, { live, held: [...heldOn(branch), ...found], onNote: (note) => found.push(note), signal: controller.signal }, agent).then(
        (out) => {
          // One that is not wanted any more has its cost all the same.
          if (controller.signal.aborted) paid(own.of, out);
          else if (out) own.ready = out;
          return out;
        },
        (error: unknown) => {
          if (job === own) job = undefined;
          // A fault beside the agent holds no compaction back, and the count ends the tries. A stop leaves its mark. A bar was
          // no try, and it can come from work that ended long ago.
          if (error instanceof Barred) return undefined;
          if (!controller.signal.aborted) failures++;
          if (error instanceof Stopped) {
            gate.leave(error, { cancelled: controller.signal.aborted });
            stop();
          }
          return undefined;
        },
      ),
    };
    job = own;
  };

  const onTurnEnd = (event: TurnEndEvent, ctx: ExtensionContext) => {
    if (event.outcome === "aborted") return stop();
    if (job && ended(job)) return undefined;
    if (event.outcome !== "completed" || host.elsewhere(ctx)) return undefined;
    const usage: ContextUsage | undefined = ctx.getContextUsage();
    if (!usage?.tokens || !ctx.model) return undefined;
    const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
    const { enabled, reserveTokens, keepRecentTokens } = settings.getCompactionSettings(ctx.model);
    const threshold = usage.contextWindow - reserveTokens;
    if (!enabled || usage.tokens < threshold - Math.min(LEAD_TOKENS, threshold * LEAD_SHARE)) return undefined;
    if (job?.ready && !event.entries.some(({ type }) => type === "compaction")) {
      const { ready, of, firstKeptEntryId } = job;
      const good = stands(job, event.context.contextEntries);
      drop();
      if (good) {
        const { summary, details, usage: cost } = ready;
        reset();
        ctx.ui.notify("deep-compact: the summary was ready ahead of time and is in place.", "info");
        return { entries: [...event.entries, { type: "compaction" as const, summary, firstKeptEntryId, details, ...(cost && { usage: cost }) }] };
      }
      paid(of, ready);
    }
    if (job || opening || failures >= MOST_FAILURES) return undefined;
    opening = true;
    // The agent goes on meanwhile. What fails here is tried again behind a later turn, or by the compaction itself.
    // The agent's next request waits for the notes that this begins. Their calls come a few steps behind the begin.
    const begun = agent.expect();
    void begin(event, ctx, settings, { tokens: usage.tokens, threshold, keepRecentTokens }).catch(() => {}).finally(() => {
      opening = false;
      setImmediate(begun);
    });
    return undefined;
  };

  // Each turn of the agent leaves its conversation in the provider's cache, with this payload.
  pi.on("before_provider_request", (event) => {
    payload = event.payload;
    sentAt = Date.now();
  });
  // pi waits for this handler ahead of each request of the agent.
  pi.on("context", async (_event, ctx) => {
    answered = lastAnswer(ctx);
    if (await agent.shut(ctx.signal)) return;
    // The agent goes on. What has not begun ends here, since an adapter could send it again later.
    failures++;
    stop();
  });
  // The first event behind an answer that calls a tool. A tool can call another one, so the session is asked for the answer.
  pi.on("tool_execution_start", (_event, ctx) => { if (lastAnswer(ctx) !== answered) agent.open(); });
  // The session holds the answer here, so what waited at the fence reads it ahead of its send.
  pi.on("turn_end", (event, ctx) => {
    agent.open();
    return onTurnEnd(event, ctx);
  });
  pi.on("agent_settled", (event) => {
    if (event.aborted) stop();
    agent.open();
  });
  for (const name of ["session_compact", "session_tree", "session_shutdown"] as const) pi.on(name as "session_compact", () => reset());

  return {
    /** The finished notes that no summary holds yet. */
    notes: (): readonly Note[] => notes,
    /** The summary that is ready or on its way, where it stands for this compaction. A compaction by hand has its own cut and words. */
    take: async ({ reason, signal, branchEntries }: Pick<SessionBeforeCompactEvent, "reason" | "signal" | "branchEntries">, onWait: () => void): Promise<Compaction | undefined> => {
      const own = job;
      if (!own || reason === "manual") {
        if (own?.ready) paid(own.of, own.ready);
        // Work that is still about to begin has no controller yet, and sees that all work has ended.
        stop();
        return undefined;
      }
      if (ended(own)) return undefined;
      if (!own.ready) onWait();
      const gone = new Promise<undefined>((resolve) => signal.addEventListener("abort", () => resolve(undefined), { once: true }));
      const out = signal.aborted ? undefined : await Promise.race([own.result, gone]);
      if (signal.aborted) stop();
      // The mark of a fork can come during the wait.
      if (ended(own)) return undefined;
      const good = out && stands(own, buildSessionProjection([...branchEntries]).entries);
      if (job === own) job = undefined;
      if (out && !good) paid(own.of, out);
      return good ? { ...out, firstKeptEntryId: own.firstKeptEntryId } : undefined;
    },
  };
}
