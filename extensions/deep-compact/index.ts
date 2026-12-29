/**
 * Replaces pi's compaction summary with one written by `foldCompaction`. Pi still chooses when to compact and which
 * messages stay. This extension is the one writer of the summary: a failure ends the compaction as pi's own failure
 * does, and the session goes on with its messages.
 */
import { join } from "node:path";
import { type CompactionEntry, type ExtensionAPI, type ExtensionContext, getAgentDir, type SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { type Item, itemsOf, keptIn } from "./aging.ts";
import { workAhead } from "./ahead.ts";
import { type Config, DEFAULT_CONFIG, readConfig } from "./config.ts";
import { type Compaction, type Details, type FoldOptions, foldCompaction, formOf, joinParts, type Preparation, splitFileLists } from "./fold.ts";
import { type Gate, heldOn, openGate } from "./gate.ts";
import { type Line, ledgerAsPart, linesOf, withoutLedger } from "./ledger.ts";
import { LOOKUP, registerLookup } from "./lookup.ts";
import { followers, sender } from "./stops.ts";

const STATUS_KEY = "deep-compact";
/** Characters of summary for each token of the session's window, so that a full summary takes about a tenth of the window. */
const WINDOW_CHARS = 0.4;
/** The window of a model that states none, such as a virtual one. */
const UNKNOWN_WINDOW = 200_000;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);

/**
 * Reads what the last compaction left: the parts of its summary, and the file lists, which pi carries forward only from
 * its own compactions. A summary of another writer is one part, and lists that the details do not hold stay in it. The
 * ledger is the last one of the branch, since a summary of another writer closes none of its lines.
 */
export function readEarlier(event: Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries">): { preparation: Preparation; earlier: string[]; aged: Item[]; ordinal: number; ledger: Line[] } {
  const { preparation } = event;
  const compactions = event.branchEntries.filter((entry): entry is CompactionEntry => entry.type === "compaction");
  const detailsOf = (entry: CompactionEntry | undefined) => (entry?.details ?? {}) as Partial<Record<keyof Details, unknown>>;
  const details = detailsOf(compactions.at(-1));
  const ledger = linesOf(detailsOf(compactions.findLast((entry) => Array.isArray(detailsOf(entry).ledger))).ledger);
  const { read, written, edited } = preparation.fileOps;
  const fileOps = { read: new Set([...read, ...strings(details.readFiles)]), written: new Set(written), edited: new Set([...edited, ...strings(details.modifiedFiles)]) };
  const summary = preparation.previousSummary ?? "";
  const text = linesOf(details.ledger).length > 0 ? withoutLedger(summary) : summary;
  const held = Array.isArray(details.readFiles) || Array.isArray(details.modifiedFiles);
  const { body } = splitFileLists(text);
  const whole = (held && body.trim() ? body : text).trim();
  // Another writer can store something else under this name, so the parts count only where they make up the text.
  const parts = strings(details.parts).filter((part) => part.trim());
  const joined = joinParts(parts).trim();
  // A path that holds `<` keeps splitFileLists from the lists behind the parts.
  const known = parts.length > 0 && (joined === body.trim() || (text.startsWith(joined) && /^\s*<(?:read|modified)-files>\n/.test(text.slice(joined.length))));
  const earlier = known ? parts : whole ? [whole] : [];
  const aged = itemsOf(earlier, known ? details.shown : undefined, keptIn(compactions.map(detailsOf)));
  return { preparation: { ...preparation, fileOps }, earlier, aged, ordinal: compactions.length + 1, ledger };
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
    // The session's model reads the summary, so its window counts and not the writer's.
    const maxChars = Math.min(config.maxChars, Math.floor((ctx.model?.contextWindow || UNKNOWN_WINDOW) * WINDOW_CHARS));
    return { config, model, maxChars };
  };

  /**
   * Writes the summary of a span. A session with no model is left to pi. `beside` stands for a summary that is written while
   * the agent works.
   */
  const compose = async ({ preparation: given, branchEntries }: Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries">, ctx: ExtensionContext, gate: Gate, more: Partial<FoldOptions>, beside = false): Promise<Compaction | undefined> => {
    const registry = ctx.modelRegistry;
    const { config, model, maxChars } = setUp(ctx, beside ? undefined : (message) => ctx.ui.notify(`deep-compact: ${message}`, "warning"));
    if (!model) return undefined;
    const { preparation, earlier, aged, ordinal, ledger } = readEarlier({ preparation: given, branchEntries });
    // Where the ledger was turned off since, its lines go on as the oldest part.
    const turnedOff = !config.ledger && ledger.length > 0;
    const former = turnedOff ? [ledgerAsPart(ledger)] : [];
    const compaction = await foldCompaction(preparation, {
      model,
      effort: config.effort,
      maxChars,
      timeLimitMs: config.timeLimit * 1_000,
      earlier: [...former, ...earlier],
      ...(config.aging && { aged: [...former.map((text) => ({ text, level: 0 })), ...aged] }),
      ...((config.aging || config.lookup) && { ordinal }),
      ...(config.lookup && { tool: LOOKUP }),
      ledger: config.ledger ? ledger : undefined,
      sessionFile: ctx.sessionManager.getSessionFile() ?? "",
      stream: sender({ stream: (requested, context, options) => registry.streamSimple(requested, context, options), next: followers(getAgentDir(), registry.getAvailable()), stay: gate.stay, bar: gate.bar, beside }),
      ...more,
    });
    if (turnedOff) compaction.details.ledger = [];
    return compaction;
  };

  // These handlers run at every turn, and the tool takes room in each request, so both are there only where the settings ask for them at the load.
  let ahead: ReturnType<typeof workAhead> | undefined;
  try {
    const atLoad = readConfig(settingsFile());
    if (atLoad.lookup) registerLookup(pi);
    if (atLoad.ahead) {
      ahead = workAhead(pi, {
        elsewhere: (ctx) => eidnaraFolds({ ctx }),
        writer: (ctx) => {
          const { config, model, maxChars } = setUp(ctx);
          const shape = { ledger: config.ledger ? [] : undefined, aged: config.aging ? [] : undefined };
          return { model, maxChars, form: formOf(shape), alone: { earlier: [], ...(config.aging && { aged: [] }) } };
        },
        compose,
      });
    }
  } catch {
    // The first compaction warns of a file that does not read.
  }

  const write = async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
    // No answer from here leaves the one of eidnara standing, whichever of the two pi asks first.
    if (eidnaraFolds({ reason: event.reason, ctx })) return;
    const { branchEntries, signal, customInstructions: focus } = event;
    const status = (text: string | undefined) => {
      try {
        ctx.ui.setStatus(STATUS_KEY, text);
      } catch {
        // The status line of a session that was reloaded meanwhile throws, and the summary still counts.
      }
    };
    if (ahead) {
      const compaction = await ahead.take(event, () => status("waiting for the summary that is on its way")).finally(() => status(undefined));
      if (signal.aborted) return { cancel: true };
      if (compaction) return { compaction };
    }
    const gate = await openGate(pi, ctx, branchEntries, { tokens: event.preparation.tokensBefore, patient: event.reason === "threshold" });
    if (gate.refusal !== undefined) return failed(gate.refusal);
    // The next try takes the notes that this one finishes, and those that it took itself.
    const notes = heldOn(branchEntries);
    try {
      const compaction = await compose(event, ctx, gate, { ...(focus ? { focus } : {}), held: [...notes, ...(ahead?.coming() ?? [])], onNote: (note) => notes.push(note), signal, onProgress: (done, count) => status(`noted ${done} of ${count} stretches`) });
      return compaction && { compaction };
    } catch (error) {
      gate.leave(error, { cancelled: signal.aborted, notes });
      if (signal.aborted) return { cancel: true };
      return failed(error instanceof Error ? error.message : String(error));
    } finally {
      status(undefined);
    }
  };
  // A throw here would let pi write a summary of its own.
  pi.on("session_before_compact", async (event, ctx) => {
    try {
      return await write(event, ctx);
    } catch (error) {
      return event.signal.aborted ? { cancel: true } : failed(error instanceof Error ? error.message : String(error));
    }
  });
}
