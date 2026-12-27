/**
 * Replaces pi's compaction summary with one written by `foldCompaction`. Pi still chooses when to compact and
 * which messages stay. When this extension cannot produce a summary, pi writes its own.
 */
import { join } from "node:path";
import { type CompactionEntry, type ExtensionAPI, getAgentDir, type SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import { type Config, DEFAULT_CONFIG, readConfig } from "./config.ts";
import { type Details, foldCompaction, type Preparation, splitFileLists } from "./fold.ts";
import { INSTRUCTIONS } from "./instructions.ts";

const STATUS_KEY = "deep-compact";
/** Stands in for the window of a session whose model states none. */
const FALLBACK_WINDOW = 200_000;

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);

/**
 * Reads what the last compaction left: its parts, and the file lists, which pi carries forward only from its own
 * compactions. A summary that this extension did not write counts as one part.
 */
export function readEarlier(event: Pick<SessionBeforeCompactEvent, "preparation" | "branchEntries">): { preparation: Preparation; earlier: string[] } {
  const { preparation } = event;
  const previous = event.branchEntries.findLast((entry): entry is CompactionEntry => entry.type === "compaction");
  const details = (previous?.details ?? {}) as Partial<Record<keyof Details, unknown>>;
  const { read, written, edited } = preparation.fileOps;
  const fileOps = { read: new Set([...read, ...strings(details.readFiles)]), written: new Set(written), edited: new Set([...edited, ...strings(details.modifiedFiles)]) };
  let earlier = strings(details.parts);
  if (earlier.length === 0 && preparation.previousSummary?.trim()) {
    const { body } = splitFileLists(preparation.previousSummary);
    // Lists that the details do not hold would be lost if they left the text.
    const held = Array.isArray(details.readFiles) || Array.isArray(details.modifiedFiles);
    earlier = [held && body.trim() ? body : preparation.previousSummary];
  }
  return { preparation: { ...preparation, fileOps }, earlier };
}

export default function deepCompact(pi: ExtensionAPI): void {
  pi.on("session_before_compact", async (event, ctx) => {
    const warn = (message: string) => ctx.ui.notify(`deep-compact: ${message}`, "warning");
    let config: Config = DEFAULT_CONFIG;
    try {
      config = readConfig(join(getAgentDir(), "deep-compact.json"));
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
    // For a virtual model pi reports the window of the model that answered last.
    const sessionWindow = ctx.getContextUsage()?.contextWindow || ctx.model?.contextWindow || FALLBACK_WINDOW;
    try {
      const { preparation, earlier } = readEarlier(event);
      const compaction = await foldCompaction(preparation, {
        model,
        sessionWindow,
        earlier,
        effort: config.effort,
        instructions: event.customInstructions ? `${INSTRUCTIONS}\n\nThe user also asks: ${event.customInstructions}` : INSTRUCTIONS,
        stream: (requested, context, options) => ctx.modelRegistry.streamSimple(requested, context, options),
        signal: event.signal,
        onProgress: (done, count) => ctx.ui.setStatus(STATUS_KEY, `summarized ${done} of ${count} parts`),
      });
      return { compaction };
    } catch (error) {
      // Without this answer a cancelled /compact goes on to pi's own summary.
      if (event.signal.aborted) return { cancel: true };
      warn(`${error instanceof Error ? error.message : error}. Pi writes this summary instead.`);
      return;
    } finally {
      ctx.ui.setStatus(STATUS_KEY, undefined);
    }
  });
}
