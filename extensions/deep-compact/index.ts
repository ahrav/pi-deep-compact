/**
 * Replaces pi's compaction summary with one written by `foldCompaction`. Pi still chooses when to compact and which
 * messages stay. This extension is the one writer of the summary: a failure ends the compaction as pi's own failure
 * does, and the session goes on with its messages.
 */
import { join } from "node:path";
import { type CompactionEntry, type ExtensionAPI, type ExtensionContext, getAgentDir, type SessionBeforeCompactEvent, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { type Config, DEFAULT_CONFIG, readConfig } from "./config.ts";
import { type Compaction, type Details, foldCompaction, type Preparation, splitFileLists } from "./fold.ts";
import { followers, isListed, list, Stopped, sender, stopsStay } from "./stops.ts";

const STATUS_KEY = "deep-compact";
/** The entry that a failure leaves in the session. An older bounded writer of summaries left the same one. */
const ENTRY = "compaction-cap";
type Failure = { stop: boolean; tokens: number };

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
  // Another writer can store something else under this name, so the parts count only where the text holds each of them.
  const parts = strings(details.parts);
  const known = Array.isArray(details.parts) && parts.length === details.parts.length && parts.every((part) => part.trim() && text.includes(part));
  return { preparation: { ...preparation, fileOps }, earlier: known && parts.length > 0 ? parts : whole ? [whole] : [] };
}

/** Pi reads `summary` inside its own try, so this error ends the compaction as pi's own failure with this text. */
const failed = (text: string) => ({
  compaction: {
    get summary(): string {
      throw new Error(text);
    },
  } as Compaction,
});

export default function deepCompact(pi: ExtensionAPI): void {
  // Another writer of summaries asks here whether this one is loaded, and then writes none.
  pi.events.on("deep-compact:writes", (ask) => {
    (ask as { yes?: boolean }).yes = true;
  });

  const write = async (event: SessionBeforeCompactEvent, ctx: ExtensionContext) => {
    const { branchEntries, preparation: { tokensBefore } } = event;
    const agentDir = getAgentDir();
    const stay = stopsStay(agentDir, ctx.cwd);
    const marks = (entries: readonly SessionEntry[]) => entries.flatMap((entry) => (entry.type === "custom" && entry.customType === ENTRY ? [(entry.data ?? {}) as Partial<Failure>] : []));
    // A stop holds for every branch and every fork, so a move to another one does not send the request again.
    const origin = branchEntries[0]?.id;
    if (stay && (marks(ctx.sessionManager.getEntries()).some((mark) => mark.stop) || isListed(agentDir, origin))) return failed("the provider stopped a summary of this session, and it is not sent again. Go on in a new session.");
    const since = branchEntries.slice(branchEntries.findLastIndex((entry) => entry.type === "compaction") + 1);
    const next = (marks(since).at(-1)?.tokens ?? 0) * 1.1;
    if (event.reason === "threshold" && tokensBefore < next) return failed(`the last summary failed. The next try comes at ${Math.ceil(next)} tokens of context, or by /compact.`);

    const warn = (message: string) => ctx.ui.notify(`deep-compact: ${message}`, "warning");
    let config: Config = DEFAULT_CONFIG;
    try {
      config = readConfig(join(agentDir, "deep-compact.json"));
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
    try {
      const { preparation, earlier } = readEarlier(event);
      const compaction = await foldCompaction(preparation, {
        model,
        effort: config.effort,
        maxChars: config.maxChars,
        timeLimitMs: config.timeLimit * 1_000,
        ...(event.customInstructions ? { focus: event.customInstructions } : {}),
        earlier,
        sessionFile: ctx.sessionManager.getSessionFile() ?? "",
        stream: sender({
          stream: (requested, context, options) => ctx.modelRegistry.streamSimple(requested, context, options),
          next: followers(agentDir, ctx.modelRegistry.getAvailable()),
          stay,
        }),
        signal: event.signal,
        onProgress: (done, count) => ctx.ui.setStatus(STATUS_KEY, `noted ${done} of ${count} stretches`),
      });
      return { compaction };
    } catch (error) {
      const stop = error instanceof Stopped;
      // A cancelled compaction leaves no mark, except for a stop that must stay.
      if (!event.signal.aborted || (stop && stay)) {
        try {
          if (stop) list(agentDir, origin);
        } catch {
          // The entry below holds the stop for this session.
        }
        try {
          pi.appendEntry(ENTRY, { stop, tokens: tokensBefore } satisfies Failure);
        } catch {
          // The end below stands where the session takes no entry.
        }
      }
      if (event.signal.aborted) return { cancel: true };
      return failed(error instanceof Error ? error.message : String(error));
    } finally {
      try {
        ctx.ui.setStatus(STATUS_KEY, undefined);
      } catch {
        // A session that was reloaded meanwhile has no status line, and the result above still counts.
      }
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
