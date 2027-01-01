/**
 * Routes a stopped summary request to another provider. `content-filter-recovery.ts` in the agent directory classifies stops, maintains
 * the provider order, records stops, and moves the session. This module loads its classification helpers directly and requests session
 * moves through pi's event bus. After a provider stops text from a session, the router sends later summary requests for that session
 * only to other providers.
 */
import { createHash } from "node:crypto";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { leaveMaker, leftMakers, load, NAMES, Stopped, Unsent } from "./stops.ts";

type AnyModel = Model<any>;
type Session = Pick<ExtensionContext, "cwd" | "sessionManager">;

export interface Recovery {
  reasonOf: (end: unknown) => string | undefined;
  makerOf: (id: string) => string;
  stoppedBy: (entries: readonly unknown[]) => ReadonlySet<string>;
  /** Returns false while a stopped turn is on its way to another provider. */
  stopsStay?: (session: Session) => boolean;
}

/**
 * Recovery requires callable `reasonOf`, `makerOf`, and `stoppedBy` exports. `recoveryOf` returns `undefined` when the file is missing
 * or fails that check.
 */
export async function recoveryOf(agentDir: string): Promise<Recovery | undefined> {
  const file = (await load(agentDir, "content-filter-recovery.ts")) as Partial<Recovery> | undefined;
  return [file?.reasonOf, file?.makerOf, file?.stoppedBy].every((part) => typeof part === "function") ? (file as Recovery) : undefined;
}

export interface Ended {
  answer: AssistantMessage;
  /** The model that the payload was built for. Undefined means that the request ended before its payload, so nothing was sent. */
  sent: AnyModel | undefined;
  asked: AnyModel;
  request: string;
  stop: boolean;
}

export interface Route {
  left: (model: AnyModel) => boolean;
  /** Waits for a pending move and returns the model that the session moved to. */
  target: () => Promise<AnyModel | undefined>;
  /**
   * `pass` returns true to retry the same request on the target model, returns false to leave stop handling to the caller, and throws
   * `Stopped` when the stop ends the request.
   */
  pass: (ended: Ended) => Promise<boolean>;
  finished: (model: AnyModel, request: string) => void;
}

/** The log uses this digest to compare message roles and content across provider attempts. */
export const requestName = (messages: readonly { role: string; content?: unknown }[]): string =>
  createHash("sha256").update(JSON.stringify(messages.map(({ role, content }) => [role, content]))).digest("hex").slice(0, 16);

const CLEAR = /^(?:false|no|none|safe|low|negligible|[\d.]*)$/i;
/** `wordsIn` treats field names along the path to a `true` value as provider words, so `{ violence: { filtered: true } }` contributes `violence`. */
const wordsIn = (value: unknown, path = ""): string[] => {
  if (typeof value === "string") return CLEAR.test(value.trim()) ? [value] : [value, path];
  if (value === true) return [path];
  return typeof value === "object" && value !== null ? Object.entries(value).flatMap(([key, held]) => (key === "requestId" ? [] : wordsIn(held, `${path} ${key}`))) : [];
};
const BIO = /(?<![a-z])bio(?!s(?![a-z])|graph|metric)/i;
const namesHarm = ({ errorMessage, rawStopReason, diagnostics }: AssistantMessage): boolean => {
  const harm = (globalThis as Record<symbol, unknown>)[Symbol.for("filter-recovery.harm")];
  return wordsIn([errorMessage, rawStopReason, diagnostics]).map((words) => words.replace(NAMES, "a name")).some((words) => BIO.test(words) || (harm instanceof RegExp && harm.test(words)));
};
const idsIn = ({ diagnostics }: AssistantMessage): unknown[] => (Array.isArray(diagnostics) ? diagnostics.flatMap((one) => one?.details?.requestId ?? []) : []);

/** `origin` is the id of the session's first entry, which its forks share. */
export function routeOf(pi: ExtensionAPI, ctx: ExtensionContext, recovery: Recovery, { agentDir, origin }: { agentDir: string; origin: string | undefined }): Route {
  const { sessionManager } = ctx;
  const gone = leftMakers(agentDir, origin);
  const known = new Set<unknown>();
  let to: AnyModel | undefined;
  let moving: Promise<unknown> = Promise.resolve();
  const left = ({ id }: AnyModel): boolean => {
    const maker = recovery.makerOf(id);
    return gone.has(maker) || recovery.stoppedBy(sessionManager.getEntries()).has(maker);
  };
  const tell = (ask: { end?: Partial<AssistantMessage>; request: string; finished?: string; unsummed?: string; moved?: Promise<boolean> }) => {
    const data = Object.assign(ask, { ctx });
    pi.events.emit("filter-recovery:summary", data);
    return data.moved;
  };
  /** Returns undefined if no listener answers, and false if no provider is left. */
  const move = async (end: AssistantMessage, request: string): Promise<boolean | undefined> => {
    const moved = tell({ end, request });
    if (moved === undefined) return undefined;
    if ((await moved) !== true) return false;
    to = ctx.model;
    return to !== undefined && !left(to);
  };
  return {
    left,
    target: async () => {
      await moving;
      return to;
    },
    pass: async ({ answer, sent, asked, request, stop }) => {
      const closed = (why: string) => new Stopped(`${why} (${typeof answer.errorMessage === "string" ? answer.errorMessage : (answer.rawStopReason ?? "no text")})`, "closed");
      if (namesHarm(answer)) throw closed("the provider named another harm");
      const named = recovery.reasonOf(answer) !== undefined;
      if (!named && (!stop || sent)) return false;
      const maker = recovery.makerOf((sent ?? asked).id);
      const ids = idsIn(answer);
      // The router ends the request when a provider wrapper returns a stored stop before dispatch.
      const stored = !sent || ids.some((id) => known.has(id)) || (recovery.makerOf(answer.model) !== maker && left({ ...sent, id: answer.model }));
      if (stored) {
        if (gone.size + recovery.stoppedBy(sessionManager.getEntries()).size === 0) throw closed("an earlier stop came back without a send");
        const at = ctx.model?.id ?? asked.id;
        tell({ end: {}, request, unsummed: at });
        throw new Unsent(`the context was not summarised. An extension gave back the end of an earlier request, and nothing was sent. The session goes on at ${at} with all its messages`);
      }
      for (const id of ids) known.add(id);
      const added = [maker, recovery.makerOf(asked.id)].filter((name) => !gone.has(name));
      for (const name of added) gone.add(name);
      // Moves run in sequence because each one depends on the session's current model.
      const turn = moving.then(() => move({ ...answer, model: sent.id }, request)).catch(() => false);
      moving = turn;
      const moved = await turn;
      if (moved === undefined) {
        for (const name of added) gone.delete(name);
        return false;
      }
      leaveMaker(agentDir, origin, maker);
      if (!moved) throw closed("the provider stopped the summary, and no other provider is left for it");
      return true;
    },
    finished: ({ id }, request) => {
      try {
        tell({ request, finished: id });
      } catch {
        return;
      }
    },
  };
}
