/**
 * Replaces pi's compaction summary with one written by `foldCompaction`. Pi still chooses when to compact and which
 * messages stay. This extension is the one writer of the summary: a failure ends the compaction as pi's own failure
 * does, and the session goes on with its messages.
 */
import { join } from "node:path";
import { type CompactionEntry, type ExtensionAPI, type ExtensionContext, getAgentDir, type SessionBeforeCompactEvent, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { type Item, itemsOf, keptIn } from "./aging.ts";
import { type Config, DEFAULT_CONFIG, readConfig, resends } from "./config.ts";
import { type Compaction, type Details, foldCompaction, joinParts, type Preparation, splitFileLists } from "./fold.ts";
import { type Line, ledgerAsPart, linesOf, withoutLedger } from "./ledger.ts";
import type { Note } from "./spans.ts";
import { Barred, followers, isListed, type Kind, list, Stopped, sender, stopsStay, turnStopped } from "./stops.ts";

const STATUS_KEY = "deep-compact";
/** The entry that a failure leaves in the session. An older bounded writer of summaries left the same one. */
const ENTRY = "compaction-cap";
type Failure = { stop: boolean; kind?: Kind; tokens: number; notes?: Note[] };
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

/** The finished notes that a failure left. An entry of the session's file can hold anything, so each field is looked at. */
const notesOf = (value: unknown): Note[] =>
  (Array.isArray(value) ? value : []).filter((note): note is Note => typeof note === "object" && note !== null && Number.isInteger(note.at) && note.at >= 0 && Number.isInteger(note.count) && typeof note.key === "string" && typeof note.text === "string" && note.text !== "");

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

  const write = async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
    const { branchEntries, preparation: { tokensBefore } } = event;
    // No answer from here leaves the one of eidnara standing, whichever of the two pi asks first.
    if (eidnaraFolds({ reason: event.reason, ctx })) return;
    const agentDir = getAgentDir();
    const settings = join(agentDir, "deep-compact.json");
    // Asked again at each send, and the first yes holds for the whole compaction. A reload meanwhile takes `ctx` away, and the session stays the same.
    const session = { cwd: ctx.cwd, sessionManager: ctx.sessionManager };
    let held = false;
    const stays = () => (held ||= !resends(settings) || stopsStay(session));
    const marks = (entries: readonly SessionEntry[]) => entries.flatMap((entry) => (entry.type === "custom" && entry.customType === ENTRY ? [(entry.data ?? {}) as Partial<Failure>] : []));
    // A stop holds for every branch and every fork, so a move to another one does not send the request again.
    const origin = branchEntries[0]?.id;
    // A closed stop holds under every setting, any other one where stops stay.
    const barred = () => {
      const closed = !stays();
      return marks(session.sessionManager.getEntries()).some((mark) => mark.stop && (mark.kind === "closed" || !closed)) || isListed(agentDir, origin, closed);
    };
    const BARRED = "the provider stopped a summary of this session, and it is not sent again. Go on in a new session.";
    if (barred()) return failed(BARRED);
    const turn = await turnStopped(branchEntries, stays);
    const turnBars = () => turn === "closed" || (turn !== undefined && stays());
    const TURN = "the provider stopped a turn that no answer follows, and a summary would send its text again. Go back to before that turn with /tree and take no summary there, or go on in a new session.";
    if (turnBars()) return failed(TURN);
    const since = branchEntries.slice(branchEntries.findLastIndex((entry) => entry.type === "compaction") + 1);
    const last = marks(since).at(-1);
    // A move in the tree leads back to the same conversation past the mark, and its size tells it there.
    const doubted = marks(session.sessionManager.getEntries()).some((mark) => mark.kind === "doubt" && mark.tokens === tokensBefore);
    if (doubted || (last?.kind === "doubt" && tokensBefore <= (last.tokens ?? 0))) return failed("the last summary may have been stopped by the provider, and the same conversation is not sent again. A later one that has grown is.");
    const next = (last?.tokens ?? 0) * 1.1;
    if (event.reason === "threshold" && tokensBefore < next) return failed(`the last summary failed. The next try comes at ${Math.ceil(next)} tokens of context, or by /compact.`);

    const status = (text: string | undefined) => {
      try {
        ctx.ui.setStatus(STATUS_KEY, text);
      } catch {
        // The status line of a session that was reloaded meanwhile throws, and the summary still counts.
      }
    };
    const registry = ctx.modelRegistry;
    const warn = (message: string) => ctx.ui.notify(`deep-compact: ${message}`, "warning");
    let config: Config = DEFAULT_CONFIG;
    try {
      config = readConfig(settings);
    } catch (error) {
      warn(`deep-compact.json is not usable (${error instanceof Error ? error.message : error}). Using the defaults.`);
    }
    let model = ctx.model;
    if (config.model) {
      const configured = ctx.modelRegistry.find(config.model.provider, config.model.id);
      if (configured) model = configured;
      else warn(`model ${config.model.provider}/${config.model.id} is not available. Using the session's model.`);
    }
    if (!model) return;
    // The next try takes the notes that this one finishes, and those that it took itself.
    const notes = notesOf(last?.notes);
    try {
      const { preparation, earlier, aged, ordinal, ledger } = readEarlier(event);
      // Where the ledger was turned off since, its lines go on as the oldest part.
      const turnedOff = !config.ledger && ledger.length > 0;
      const former = turnedOff ? [ledgerAsPart(ledger)] : [];
      const compaction = await foldCompaction(preparation, {
        model,
        effort: config.effort,
        // The session's model reads the summary, so its window counts and not the writer's.
        maxChars: Math.min(config.maxChars, Math.floor((ctx.model?.contextWindow || UNKNOWN_WINDOW) * WINDOW_CHARS)),
        timeLimitMs: config.timeLimit * 1_000,
        ...(event.customInstructions ? { focus: event.customInstructions } : {}),
        earlier: [...former, ...earlier],
        ...(config.aging && { aged: [...former.map((text) => ({ text, level: 0 })), ...aged], ordinal }),
        ledger: config.ledger ? ledger : undefined,
        sessionFile: ctx.sessionManager.getSessionFile() ?? "",
        held: [...notes],
        onNote: (note) => notes.push(note),
        stream: sender({
          stream: (requested, context, options) => registry.streamSimple(requested, context, options),
          next: followers(agentDir, ctx.modelRegistry.getAvailable()),
          stay: stays,
          // The word, or the mark of a fork, can come during this compaction.
          bar: () => {
            if (barred()) throw new Barred(BARRED);
            if (turnBars()) throw new Barred(TURN);
          },
        }),
        signal: event.signal,
        onProgress: (done, count) => status(`noted ${done} of ${count} stretches`),
      });
      if (turnedOff) compaction.details.ledger = [];
      return { compaction };
    } catch (error) {
      const stop = error instanceof Stopped;
      // A cancelled compaction leaves no mark, except for a stop that must stay.
      if (!(error instanceof Barred) && (!event.signal.aborted || (stop && (error.kind !== "again" || stays())))) {
        try {
          if (stop) list(agentDir, origin, error.kind === "closed");
        } catch {
          // The entry below holds the stop for this session.
        }
        try {
          pi.appendEntry(ENTRY, { stop, ...(stop && { kind: error.kind }), tokens: tokensBefore, ...(notes.length > 0 && { notes }) } satisfies Failure);
        } catch {
          // The end below stands where the session takes no entry.
        }
      }
      if (event.signal.aborted) return { cancel: true };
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
