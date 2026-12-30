/**
 * Replaces pi's compaction summary with one written by `foldCompaction`. Pi still chooses when to compact and which
 * messages stay. This extension is the one writer of the summary: a failure ends the compaction as pi's own failure
 * does, and the session goes on with its messages.
 */
import { join } from "node:path";
import { type CompactionEntry, type ExtensionAPI, type ExtensionContext, getAgentDir, type SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { workAhead } from "./ahead.ts";
import { type Config, DEFAULT_CONFIG, LEAST_CHARS, readConfig } from "./config.ts";
import { type Compaction, type Details, type FoldOptions, foldCompaction, joinParts, type Preparation, splitFileLists } from "./fold.ts";
import { type Gate, heldOn, openGate } from "./gate.ts";
import { followers, REFUSED, refuses, sender } from "./stops.ts";

const STATUS_KEY = "deep-compact";
/** Characters of a summary for each token that it takes, as measured on coding sessions. */
const TOKEN_CHARS = 2.5;
/** Pi counts the messages that stay with 4 characters for a token, and a provider counts this many times as much. */
const KEPT_TOKENS = 1.6;
/** The share of the free part of the window that a summary may take. The rest is for the work up to the next compaction. */
const SUMMARY_SHARE = 0.5;
/** The window of a model that states none, such as a virtual one. */
const UNKNOWN_WINDOW = 200_000;
/** The longest time for which pi may take over an answer, and the time between two looks at it. */
const TAKEN_MS = 60_000;
const LOOK_MS = 5;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);

/**
 * Reads what the last compaction left: the parts of its summary, and the file lists, which pi carries forward only from
 * its own compactions. A summary of another writer is one part, and lists that the details do not hold stay in it.
 */
export function readEarlier(event: Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries">): { preparation: Preparation; earlier: string[] } {
  const { preparation } = event;
  const previous = event.branchEntries.findLast((entry): entry is CompactionEntry => entry.type === "compaction");
  const details = (previous?.details ?? {}) as Partial<Record<keyof Details, unknown>>;
  const { read, written, edited } = preparation.fileOps;
  const fileOps = { read: new Set([...read, ...strings(details.readFiles)]), written: new Set(written), edited: new Set([...edited, ...strings(details.modifiedFiles)]) };
  const text = preparation.previousSummary ?? "";
  const held = Array.isArray(details.readFiles) || Array.isArray(details.modifiedFiles);
  const { body } = splitFileLists(text);
  const whole = (held && body.trim() ? body : text).trim();
  // Another writer can store something else under this name, so the parts count only where they make up the text.
  const parts = strings(details.parts).filter((part) => part.trim());
  const joined = joinParts(parts).trim();
  // A path that holds `<` keeps splitFileLists from the lists behind the parts.
  const known = parts.length > 0 && (joined === body.trim() || (text.startsWith(joined) && /^\s*<(?:read|modified)-files>\n/.test(text.slice(joined.length))));
  return { preparation: { ...preparation, fileOps }, earlier: known ? parts : whole ? [whole] : [] };
}

/** Pi reads `summary` inside its own try, so this error ends the compaction as pi's own failure with this text. */
const failed = (text: string) => ({
  compaction: {
    get summary(): string {
      throw new Error(text);
    },
  } as Compaction,
});

/** What goes over pi's event bus. A listener sets `yes` before it returns. */
type Ask = { yes?: boolean; reason?: SessionBeforeCompactEvent["reason"]; ctx?: ExtensionContext };

export default function deepCompact(pi: ExtensionAPI): void {
  /**
   * True where eidnara answers this compaction itself, with a summary of its own or a cancel. Of the two, eidnara goes
   * first: it folds turns ahead of a compaction, and a second summary would stand beside its text. With no `ctx` the
   * question is about the process.
   */
  const eidnaraFolds = ({ reason, ctx }: Ask): boolean => {
    const ask: Ask = { ...(reason && { reason }), ...(ctx && { ctx }) };
    pi.events.emit("eidnara:folds", ask);
    return ask.yes === true;
  };
  // Another writer of summaries asks here whether this one writes, and then writes none.
  pi.events.on("deep-compact:writes", (asked) => {
    const ask = asked as Ask;
    if (!eidnaraFolds(ask)) ask.yes = true;
  });

  const settingsFile = () => join(getAgentDir(), "deep-compact.json");
  /**
   * The length of the whole summary. The session's model reads it, so the window of that model counts and not the writer's. What
   * pi keeps free and the messages that stay are no room for it. A summary that takes all the rest makes pi compact at each turn.
   */
  const limitOf = ({ maxChars }: Config, ctx: ExtensionContext, { reserveTokens, keepRecentTokens }: Preparation["settings"]): number => {
    const free = (ctx.model?.contextWindow || UNKNOWN_WINDOW) - reserveTokens - keepRecentTokens * KEPT_TOKENS;
    return Math.min(maxChars, Math.max(LEAST_CHARS, Math.floor(free * SUMMARY_SHARE * TOKEN_CHARS)));
  };
  /** The settings and the model that writes. `warn` hears of what does not read. */
  const setUp = (ctx: ExtensionContext, warn: (message: string) => void = () => {}) => {
    let config: Config = DEFAULT_CONFIG;
    try {
      config = readConfig(settingsFile());
    } catch (error) {
      warn(`deep-compact.json is not usable (${error instanceof Error ? error.message : error}). Using the defaults.`);
    }
    let model = ctx.model;
    if (config.model) {
      const configured = ctx.modelRegistry.find(config.model.provider, config.model.id);
      if (configured) model = configured;
      else warn(`model ${config.model.provider}/${config.model.id} is not available. Using the session's model.`);
    }
    return { config, model };
  };

  /**
   * Writes the summary of a span. A session with no model is left to pi. `beside` stands for a summary that is written while
   * the agent works.
   */
  const compose = async ({ preparation: given, branchEntries }: Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries">, ctx: ExtensionContext, gate: Gate, more: Partial<FoldOptions>, beside = false): Promise<Compaction | undefined> => {
    const registry = ctx.modelRegistry;
    const { config, model } = setUp(ctx, beside ? undefined : (message) => ctx.ui.notify(`deep-compact: ${message}`, "warning"));
    if (!model) return undefined;
    const { preparation, earlier } = readEarlier({ preparation: given, branchEntries });
    return foldCompaction(preparation, {
      model,
      effort: config.effort,
      maxChars: limitOf(config, ctx, preparation.settings),
      timeLimitMs: config.timeLimit * 1_000,
      earlier,
      sessionFile: ctx.sessionManager.getSessionFile() ?? "",
      stream: sender({ stream: (requested, context, options) => registry.streamSimple(requested, context, options), next: followers(getAgentDir(), registry.getAvailable()), stay: gate.stay, bar: gate.bar, beside }),
      ...more,
    });
  };

  // pi keeps a refusal in the agent's stream as an answer that ended well, so its mark goes into the session as it arrives.
  // pi waits for this handler ahead of the answer's end.
  pi.on("provider_stream_event", ({ data }, ctx) => {
    if (!refuses(data)) return;
    const last = ctx.sessionManager.getLeafEntry();
    if (last?.type !== "custom" || last.customType !== REFUSED) pi.appendEntry(REFUSED);
  });

  // These handlers run at every turn, so they are there only where the settings ask for them at the load.
  let ahead: ReturnType<typeof workAhead> | undefined;
  try {
    if (readConfig(settingsFile()).ahead) ahead = workAhead(pi, { elsewhere: (ctx) => eidnaraFolds({ ctx }), writer: (ctx) => setUp(ctx).model, compose });
  } catch {
    // The first compaction warns of a file that does not read.
  }

  const write = async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
    const { branchEntries, signal, customInstructions: focus } = event;
    const status = (text: string | undefined) => {
      try {
        ctx.ui.setStatus(STATUS_KEY, text);
      } catch {
        // The status line of a session that was reloaded meanwhile throws, and the summary still counts.
      }
    };
    if (ahead) {
      let waits = false;
      const compaction = await ahead.take(event, () => {
        waits = true;
        status("waiting for the summary that is on its way");
      });
      if (waits) status(undefined);
      if (signal.aborted) return { cancel: true };
      if (compaction) return { compaction };
    }
    const gate = await openGate(pi, ctx, branchEntries, { tokens: event.preparation.tokensBefore, patient: event.reason === "threshold" });
    if (gate.refusal !== undefined) return failed(gate.refusal);
    // The next try takes the notes that this one finishes, and those that it took itself.
    const notes = heldOn(branchEntries);
    try {
      const compaction = await compose(event, ctx, gate, { ...(focus ? { focus } : {}), held: [...notes, ...(ahead?.notes() ?? [])], onNote: (note) => notes.push(note), signal, onProgress: (done, count) => status(`noted ${done} of ${count} stretches`) });
      return compaction && { compaction };
    } catch (error) {
      gate.leave(error, { cancelled: signal.aborted, notes });
      if (signal.aborted) return { cancel: true };
      return failed(error instanceof Error ? error.message : String(error));
    } finally {
      status(undefined);
    }
  };
  /**
   * The compaction that is at work, from pi's question until pi has taken the answer. `answered` is true once this extension has
   * given it: pi still asks the extensions behind this one, and takes the summary or the failure after that.
   */
  interface Slot { stop: AbortController; answered: boolean; free: Promise<void>; release: () => void }
  let slot: Slot | undefined;
  const takeSlot = (): Slot => {
    let done!: () => void;
    const own: Slot = {
      stop: new AbortController(), answered: false, free: new Promise((resolve) => { done = resolve; }),
      release: () => {
        if (slot === own) slot = undefined;
        done();
      },
    };
    slot = own;
    return own;
  };
  // pi tells by these two that it has taken an answer. One that comes ahead of the answer from here is about another compaction.
  const taken = () => { if (slot?.answered) slot.release(); };
  pi.on("session_compact", taken);
  pi.on("session_compact_failed", taken);
  /** Frees the slot also where pi tells nothing: once pi is idle, and behind a minute at the latest. */
  const settle = async (own: Slot, ctx: ExtensionContext) => {
    own.answered = true;
    const last = performance.now() + TAKEN_MS;
    try {
      while (slot === own && !ctx.isIdle() && performance.now() < last) await new Promise((next) => setTimeout(next, LOOK_MS).unref());
    } catch {
      // The session was replaced, and its context throws.
    }
    own.release();
  };
  /**
   * Beside the compaction that is at work a second one writes nothing: it would send the same messages, also those that a
   * provider stopped meanwhile. pi lets two commands through that it gets in the same instant. It has one controller for them, so
   * an abort reaches the later one alone, and the one that ends first takes that controller from the other.
   */
  const beside = async ({ stop, free }: Slot, { signal }: SessionBeforeCompactEvent) => {
    const abort = () => stop.abort();
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    await free;
    signal.removeEventListener("abort", abort);
    return signal.aborted ? { cancel: true } : failed("another compaction of this session was at work, so this one wrote nothing.");
  };
  /** True where the session was compacted since pi prepared this compaction, so that its messages have a summary. */
  const late = ({ branchEntries }: SessionBeforeCompactEvent, ctx: ExtensionContext): boolean => {
    const known = new Set(branchEntries.map(({ id }) => id));
    return ctx.sessionManager.getBranch().some(({ type, id }) => type === "compaction" && !known.has(id));
  };
  // A throw here would let pi write a summary of its own.
  pi.on("session_before_compact", async (event, ctx) => {
    let own: Slot | undefined;
    try {
      // No answer from here leaves the one of eidnara standing, whichever of the two pi asks first.
      if (eidnaraFolds({ reason: event.reason, ctx })) return;
      if (slot) return await beside(slot, event);
      if (late(event, ctx)) return event.signal.aborted ? { cancel: true } : failed("the session was compacted meanwhile, so this compaction wrote nothing.");
      own = takeSlot();
      return await write({ ...event, signal: AbortSignal.any([event.signal, own.stop.signal]) }, ctx);
    } catch (error) {
      return event.signal.aborted ? { cancel: true } : failed(error instanceof Error ? error.message : String(error));
    } finally {
      if (own) void settle(own, ctx);
    }
  });
}
