/**
 * What keeps a session from sending a summary: a stop from before, a stopped turn, or a try that failed at this size. Each
 * way into a summary goes through here, and each failure leaves its mark here.
 */
import { join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { resends } from "./config.ts";
import type { Note } from "./spans.ts";
import { Barred, isListed, type Kind, list, Stopped, stopsStay, turnStopped, wider } from "./stops.ts";

/** The entry that a failure leaves in the session. An older bounded writer of summaries left the same one. */
const ENTRY = "compaction-cap";
type Failure = { stop: boolean; kind?: Kind; tokens: number; notes?: readonly Note[] };

const BARRED = "the provider stopped a summary of this session, and it is not sent again. Go on in a new session.";
const TURN = "the provider stopped a turn that no answer follows, and a summary would send its text again. Go back to before that turn with /tree and take no summary there, or go on in a new session.";

/** The finished notes that an entry holds. A session's file can hold anything under a name, so each field is looked at. */
const notesOf = (value: unknown): Note[] =>
  (Array.isArray(value) ? value : []).filter((note): note is Note => typeof note === "object" && note !== null && Number.isInteger(note.at) && note.at >= 0 && Number.isInteger(note.count) && typeof note.key === "string" && typeof note.text === "string" && note.text !== "");

const marks = (entries: readonly SessionEntry[]) => entries.flatMap((entry) => (entry.type === "custom" && entry.customType === ENTRY ? [(entry.data ?? {}) as Partial<Failure>] : []));
const sinceCompaction = (branch: readonly SessionEntry[]): readonly SessionEntry[] => branch.slice(branch.findLastIndex((entry) => entry.type === "compaction") + 1);
/** The finished notes that the last failure since the last compaction of this branch left. */
export const heldOn = (branch: readonly SessionEntry[]): Note[] => notesOf(marks(sinceCompaction(branch)).at(-1)?.notes);

/** The entries of the branch from its end back to its start, read as far as they are asked for. */
export function* backwards(session: Pick<ExtensionContext["sessionManager"], "getLeafEntry" | "getEntry">): Generator<SessionEntry> {
  for (let entry = session.getLeafEntry(); entry; entry = entry.parentId ? session.getEntry(entry.parentId) : undefined) yield entry;
}

export interface Gate {
  /** Why no summary may go out now. */
  refusal?: string;
  /** True where a stopped request must not be sent again. */
  stay: () => boolean;
  /** Why the session may send nothing now. The agent goes on beside the work, so its last turn is read again each time. */
  barred: () => string | undefined;
  /** Throws where `barred` gives a reason. The word, or the mark of a fork, can come during a compaction. */
  bar: () => void;
  /** Leaves the mark of a failure. A cancel leaves none, except for a stop that must stay. */
  leave: (error: unknown, more: { cancelled: boolean; notes?: readonly Note[] }) => void;
}

/**
 * `patient` holds a try back until the context has grown by a tenth since the last failure. `turns` gives the branch as it stands,
 * the newest entry first, for work beside an agent that goes on. While a compaction runs the agent waits, and `branch` is that one.
 */
export async function openGate(pi: ExtensionAPI, ctx: ExtensionContext, branch: readonly SessionEntry[], { tokens, patient, turns = () => branch.toReversed() }: { tokens: number; patient: boolean; turns?: () => Iterable<SessionEntry> }): Promise<Gate> {
  const agentDir = getAgentDir();
  const settings = join(agentDir, "deep-compact.json");
  // Asked again at each send, and the first yes holds for the whole compaction. A reload meanwhile takes `ctx` away, and the session stays the same.
  const session = { cwd: ctx.cwd, sessionManager: ctx.sessionManager };
  let held = false;
  const stay = () => (held ||= !resends(settings) || stopsStay(session));
  // A stop holds for every branch and every fork, so a move to another one does not send the request again.
  const origin = branch[0]?.id;
  // A closed stop holds under every setting, any other one where stops stay.
  const marked = () => {
    const closed = !stay();
    return marks(session.sessionManager.getEntries()).some((mark) => mark.stop && (mark.kind === "closed" || !closed)) || isListed(agentDir, origin, closed);
  };
  // The first rule that keeps stops holds before the host test loads. A mark may already forbid this try.
  const markedAtOpen = marked();
  const reads = markedAtOpen ? () => undefined : await wider(agentDir, stay);
  const barred = (): string | undefined => {
    if (markedAtOpen || marked()) return BARRED;
    const turn: Kind | undefined = turnStopped(turns(), reads);
    return turn === "closed" || (turn !== undefined && stay()) ? TURN : undefined;
  };
  const refusal = (): string | undefined => {
    const bar = barred();
    if (bar !== undefined) return bar;
    const last = marks(sinceCompaction(branch)).at(-1);
    // A move in the tree leads back to the same conversation past the mark, and its size tells it there.
    const doubted = marks(session.sessionManager.getEntries()).some((mark) => mark.kind === "doubt" && mark.tokens === tokens);
    if (doubted || (last?.kind === "doubt" && tokens <= (last.tokens ?? 0))) return "the last summary may have been stopped by the provider, and the same conversation is not sent again. A later one that has grown is.";
    const next = (last?.tokens ?? 0) * 1.1;
    return patient && tokens < next ? `the last summary failed. The next try comes at ${Math.ceil(next)} tokens of context, or by /compact.` : undefined;
  };
  const refused = refusal();
  return {
    ...(refused !== undefined && { refusal: refused }),
    stay,
    barred,
    bar: () => {
      const reason = barred();
      if (reason !== undefined) throw new Barred(reason);
    },
    leave: (error, { cancelled, notes = [] }) => {
      const stop = error instanceof Stopped;
      if (error instanceof Barred || (cancelled && !(stop && (error.kind !== "again" || stay())))) return;
      try {
        if (stop) list(agentDir, origin, error.kind);
      } catch {
        // The entry below holds the stop for this session.
      }
      try {
        pi.appendEntry(ENTRY, { stop, ...(stop && { kind: error.kind }), tokens, ...(notes.length > 0 && { notes }) } satisfies Failure);
      } catch {
        // The end of the compaction stands where the session takes no entry.
      }
    },
  };
}
