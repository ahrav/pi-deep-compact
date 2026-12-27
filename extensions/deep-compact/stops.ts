/**
 * What follows a request that brings no summary. A provider's stop on the request's content, an ordinary fault, and
 * every other failure have rules of their own, see `sender`.
 */
import { appendFileSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type AssistantMessage, isRetryableAssistantError, type Model } from "@earendil-works/pi-ai";
import { type compact, getAgentDir } from "@earendil-works/pi-coding-agent";

export type Stream = NonNullable<Parameters<typeof compact>[7]>;
type AnyModel = Model<any>;

/** A provider stopped the request because of its content. */
export class Stopped extends Error {}

/** The answer reached the model's output limit. */
export class TooLong extends Error {}

/** The words of a provider's stop in an error text or in a raw stop reason. Doubt counts as a stop. */
const STOP = new RegExp(
  "provider[ _-]{0,3}stopped with: (?!error|malformed)|stopped by the provider|content.{0,3}filter|usage[^a-z0-9]*polic|safeguard|" +
    "safety|classifier|guardrail|blocked|refusal|refused to|sensitive|cyber[ _-]{0,3}polic|high[- ]risk cyber|" +
    "content management polic|model[ _-]?armor|blocklist|prohibited|recitation|spii|moderation|flagged|inappropriate|content exists risk",
  "i",
);
/** Sends of one request on one model: the first and three more. */
const SENDS = 4;
/** How long a request may take to end behind its abort, so that its partial text can still be read. */
const GRACE_MS = 1_000;

const textOf = (answer: AssistantMessage) => answer.content.map((part) => (part.type === "text" ? part.text : "")).join("").trim();

/** Refusals of the transport and of a relay, and faults of the model's output. They judge no request. */
const NO_STOP = /NGHTTP2_REFUSED_STREAM|refused by the harness|provider[ _-]{0,3}stopped with: (?:error|malformed)\w*/gi;
type Reads = (answer: AssistantMessage) => boolean;
/** The stop test of `extensions/model-fallback.ts` in the agent directory, which reads more forms than STOP. Without that file STOP stands alone. */
const wider = (agentDir: string): Promise<Reads | undefined> =>
  import(pathToFileURL(join(agentDir, "extensions/model-fallback.ts")).href).then((file: { stopped?: Reads }) => file.stopped, () => undefined);

/** A short answer with no heading is a model that declines in words, which counts as a stop. */
const isStop = (answer: AssistantMessage, text: string, reads?: Reads) =>
  STOP.test(`${answer.rawStopReason} ${answer.errorMessage}`) || reads?.({ ...answer, errorMessage: answer.errorMessage?.replace(NO_STOP, "cut") } as AssistantMessage) === true || (answer.stopReason === "stop" && text.length > 0 && text.length < 1_000 && !/^#/m.test(text));

const real = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * True where a stopped request must not be sent again: PI_STOPS_STAY is set to anything but an empty value or 0, or the
 * working directory lies at or below a line of `stops-stay-dirs.txt` in the agent directory. `~` is the home directory
 * and `#` opens a comment line. A list that stands and cannot be read counts as a list of every directory.
 */
export function stopsStay(agentDir: string, cwd: string, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!["", "0"].includes(env.PI_STOPS_STAY ?? "")) return true;
  let text: string;
  try {
    text = readFileSync(join(agentDir, "stops-stay-dirs.txt"), "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  const at = `${real(cwd)}/`;
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  return lines.some((line) => at.startsWith(`${real(line.replace(/^~(?=\/|$)/, homedir())).replace(/\/+$/, "")}/`));
}

/**
 * The sessions with a stopped summary, by the id of their first entry. A fork keeps that id, so the list covers a session,
 * its source and each other fork of it. A list that stands and cannot be read covers every session.
 */
const listOf = (agentDir: string) => join(agentDir, "deep-compact-stops.txt");

export function isListed(agentDir: string, id: string | undefined): boolean {
  try {
    return id !== undefined && readFileSync(listOf(agentDir), "utf8").split("\n").includes(id);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

export function list(agentDir: string, id: string | undefined): void {
  if (id !== undefined) appendFileSync(listOf(agentDir), `${id}\n`);
}

/**
 * The models that follow the first, most preferred first: the words `provider/model` of FILTER_RECOVERY_ORDER, else the
 * ids in `extensions/model-ladder.json` of the agent directory. An id alone means the first available model of that id.
 * With neither, a request stays on its own model.
 */
export function followers(agentDir: string, available: readonly AnyModel[], env: NodeJS.ProcessEnv = process.env): AnyModel[] {
  let words: unknown = env.FILTER_RECOVERY_ORDER?.split(/\s+/).filter(Boolean);
  if (words === undefined) {
    try {
      words = JSON.parse(readFileSync(join(agentDir, "extensions/model-ladder.json"), "utf8"));
    } catch {
      // The file is missing or broken, so there is no order.
    }
  }
  if (!Array.isArray(words)) return [];
  return words.flatMap((word) => available.find((model) => word === model.id || word === `${model.provider}/${model.id}`) ?? []);
}

const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const end = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener("abort", end, { once: true });
    if (signal.aborted) end();
  });

export interface SenderOptions {
  stream: Stream;
  /** Models behind the one that a request names. */
  next?: readonly AnyModel[];
  /** A stopped request is sent once, on one model. */
  stay?: boolean;
  baseDelayMs?: number;
}

/**
 * A stream function that gives the first good answer to a request. The words of the request stay as they are.
 *
 * - A stop: with `stay` it ends all sending. Else the request goes out up to three more times on the same model, then
 *   to the next model that has room for it.
 * - An ordinary fault, such as a limit or a cut connection: up to three more times with a growing wait, then the next model.
 * - An answer that ends on its length: `TooLong`, so that the caller asks for less.
 * - Any other failure: the next model.
 *
 * Behind an abort the answer is what the model had written by then.
 */
export function sender({ stream, next = [], stay = false, baseDelayMs = 2_000 }: SenderOptions): Stream {
  return async (first, context, options) => {
    const signal = options?.signal ?? new AbortController().signal;
    const size = context.messages.reduce((sum, { content }) => sum + (typeof content === "string" ? content.length : content.reduce((n, part) => n + ("text" in part ? part.text.length : 0), 0)), 0);
    const roomy = next.filter((model) => (model.id !== first.id || model.provider !== first.provider) && (!model.contextWindow || size <= model.contextWindow * 1.2));
    let failure = new Error("no request was sent");
    const reads = await wider(getAgentDir());
    // Some providers hand a stopped request to another model by themselves. Where stops stay, the request names none: neither
    // here nor behind a virtual model, whose own model pi puts in later.
    const alone = stay ? { ...options, onPayload: async (payload: unknown, model: AnyModel) => {
      const sent = (await options?.onPayload?.(payload, model)) ?? payload;
      if (typeof sent !== "object" || sent === null || !("fallbacks" in sent)) return sent;
      const { fallbacks: _, ...rest } = sent;
      return rest;
    } } : options;
    for (const place of [first, ...roomy]) {
      const model = stay && place.compat ? { ...place, compat: { ...place.compat, allowedFallbackModels: [] } } : place;
      for (let sent = 1; sent <= SENDS; sent++) {
        signal.throwIfAborted();
        const running = stream(model, context, alone);
        const ended = Promise.resolve(running).then((answer) => answer.result());
        const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => setTimeout(() => reject(new Error("the request did not end")), GRACE_MS).unref(), { once: true }));
        const answer = await Promise.race([ended, late]);
        const text = textOf(answer);
        // A stop can come beside an abort, and it counts there too.
        if (isStop(answer, text, reads)) {
          failure = new Stopped(`the provider stopped the summary (${answer.errorMessage ?? answer.rawStopReason ?? "the model declined"})`);
          if (stay) throw failure;
          if (signal.aborted) return running;
          continue;
        }
        if (signal.aborted) return running;
        if (answer.stopReason === "stop" && text) return running;
        if (answer.stopReason === "length") throw new TooLong("the answer ended on length");
        failure = new Error(answer.errorMessage ?? (answer.stopReason === "stop" ? "the model returned an empty summary" : `the answer ended on ${answer.stopReason}`));
        if (!isRetryableAssistantError(answer)) break;
        if (sent < SENDS) await pause(baseDelayMs * 2 ** (sent - 1), signal);
      }
    }
    throw failure;
  };
}
