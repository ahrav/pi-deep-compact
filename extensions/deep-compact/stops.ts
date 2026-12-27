/**
 * What follows a request that brings no summary. A provider's stop on the request's content, an ordinary fault, and
 * every other failure have rules of their own, see `sender`.
 */
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { type AssistantMessage, isRetryableAssistantError, type Model } from "@earendil-works/pi-ai";
import { type compact, getAgentDir } from "@earendil-works/pi-coding-agent";
import { goesAgain } from "./again.ts";

export type Stream = NonNullable<Parameters<typeof compact>[7]>;
type AnyModel = Model<any>;

/** A provider stopped the request because of its content. Where `closed`, the request goes out no more, whatever the settings say. */
export class Stopped extends Error {
  readonly closed: boolean;
  constructor(message: string, closed = false) {
    super(message);
    this.closed = closed;
  }
}

/** A stop from before keeps the request from being sent. It brings no new stop, so it leaves no mark. */
export class Barred extends Stopped {}

/** The answer reached the model's output limit. */
export class TooLong extends Error {}

/** The words of a provider's stop in an error text or in a raw stop reason. */
const STOP = new RegExp(
  "stopped by the provider|content.{0,3}filter|usage[^a-z0-9]*polic|safeguard|" +
    "safety|classifier|guardrail|blocked|refusal|refused to|sensitive|cyber[ _-]{0,3}polic|high[- ]risk cyber|" +
    "content management polic|model[ _-]?armor|blocklist|prohibited|recitation|spii|moderation|flagged|inappropriate|content exists risk|" +
    "(?:bio|content|misalignment)_policy|pup_limited|\\bescalation\\b",
  "i",
);
/** Stop reasons for a fault of the model's output, of the provider or of the request's form, and for an answer cut at a bound. None judges the content. */
const FAULT = new RegExp(
  "^(?:malformed_(?:model_output|tool_use|function_call|response)|no_image|unexpected_tool_call|too_many_tool_calls|schema_enforcement_failed|" +
    "error|failed|cancelled|network_error|missing_thought_signature|max_messages|steered|budget_exceeded)$",
  "i",
);
/** Refusals of the transport and of a relay. They judge no request. */
const TRANSPORT = /(?:NGHTTP2_)?REFUSED_STREAM|connection\W{0,2}refused|refused by the harness/gi;
/** The words that pi writes ahead of a provider's stop reason. */
const REASON = /\b(?:provider stopped with|provider finish_reason|response incomplete|native_finish_reason|interaction ended with status):? *([\w.-]+)/gi;
/** A stop reason that stands in an error text. */
const WRITTEN = /(?:(?:stop|finish)[ _-]?reasons?\W*|incomplete: *)(?=([\w.:=/-]+))/gi;
/** Sends of one request on one model: the first and three more. */
const SENDS = 4;
/** How long a request may take to end behind its abort, so that its partial text can still be read. */
const GRACE_MS = 1_000;

const textOf = (answer: AssistantMessage) => answer.content.map((part) => (part.type === "text" ? part.text : "")).join("").trim();

type Reads = (answer: AssistantMessage) => boolean;
/** How long the file of `wider` may take to load. */
const LOAD_MS = 10_000;

/**
 * The stop test of `extensions/model-fallback.ts` in the agent directory, which reads more forms than STOP. Without that
 * file or that test STOP stands alone. Where the file does not load or its test throws, nobody can say what an error
 * was, so each one counts as a stop where stops stay.
 */
async function wider(agentDir: string, stays: () => boolean): Promise<Reads> {
  const file = join(agentDir, "extensions/model-fallback.ts");
  const doubt: Reads = ({ stopReason }) => stopReason === "error" && stays();
  if (!existsSync(file)) return () => false;
  const slow = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), LOAD_MS).unref());
  const loaded = await Promise.race([import(pathToFileURL(file).href) as Promise<{ stopped?: unknown }>, slow]).catch(() => undefined);
  if (!loaded) return doubt;
  const { stopped } = loaded;
  if (typeof stopped !== "function") return () => false;
  return (answer) => {
    try {
      return stopped(answer) === true;
    } catch {
      return doubt(answer);
    }
  };
}

/** True where a provider stopped the request for its content, or may have: a reason that no list here names counts too. */
function isStop(answer: AssistantMessage, text: string, reads: Reads): boolean {
  let unknown = /without a provider reason/i.test(answer.errorMessage ?? "");
  const rawStopReason = answer.rawStopReason?.split(".").filter((part) => !FAULT.test(part)).join(".");
  const errorMessage = answer.errorMessage?.replace(TRANSPORT, "cut").replace(REASON, (_, reason: string) => {
    // The period of a sentence can follow the reason.
    if (FAULT.test(reason.replace(/\.+$/, ""))) return "cut";
    unknown = true;
    return `stop_reason: ${reason}`;
  });
  const read = { ...answer, rawStopReason, errorMessage } as AssistantMessage;
  // At another end than an error the wider test reads the words alone: those of the text, and more of them in a stop reason.
  const stopReasons = [...(errorMessage ?? "").matchAll(WRITTEN)].map(([, reason]) => reason);
  if (unknown || STOP.test(`${rawStopReason} ${errorMessage}`) || reads(read) || reads({ ...read, stopReason: "stop", stopReasons } as AssistantMessage)) return true;
  // A short answer with no heading is a model that declines in words.
  return answer.stopReason === "stop" && text.length > 0 && text.length < 1_000 && !/^#/m.test(text);
}

const says = (value: string | undefined) => !["", "0"].includes(value ?? "");
/** The setting when this file loaded. */
const saidAtLoad = says(process.env.PI_STOPS_STAY);
type Session = { cwd: string; sessionManager: { getCwd(): string; getHeader(): { cwd?: string } | null } };

/** The path as the kernel follows it, also through a link whose target holds `..`. */
const real = realpathSync.native;

/** The text of a file, or undefined where none stands. A link that leads nowhere and a file that does not read throw. */
const textAt = (file: string): string | undefined => {
  if (!lstatSync(file, { throwIfNoEntry: false })) return undefined;
  // A plain open of a pipe would wait for its writer.
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    if (fstatSync(fd).isFIFO()) throw new Error("the file is a pipe");
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
};

/** A whole path. One with `..` can mean two directories, one by its words and one behind a link, so it does not read. */
const whole = (path: string): string => {
  if (!isAbsolute(path) || path.split(sep).includes("..")) throw new Error("the path is no whole path");
  return resolve(path);
};

/** The paths of a line of the list: its own words and its real path. A line may name a directory that this host lacks, and the part of it that stands has to read. */
const pathsOf = (line: string): string[] => {
  const path = whole(line.replace(/^~(?=\/|$)/, homedir()));
  let stands = path;
  while (!lstatSync(stands, { throwIfNoEntry: false }) && dirname(stands) !== stands) stands = dirname(stands);
  return [path, join(real(stands), relative(stands, path))];
};

/** A directory and each one above it, by its own words and by the real path of each. */
const upFrom = (dir: string): string[] => {
  if (!statSync(dir).isDirectory()) throw new Error("the path names no directory");
  const up = (path: string): string[] => [path, ...(dirname(path) === path ? [] : up(dirname(path)))];
  const own = up(whole(dir));
  return [...own, ...own.flatMap((path) => up(real(path)))];
};

/**
 * True where a stopped request must not be sent again in the session of `ctx`. Each of these is enough: PI_STOPS_STAY, now
 * or when this file loaded, set to anything but an empty value or 0; and a line of `stops-stay-dirs.txt` that names the
 * directory of the session, that of the process, or one above either. pi resumes a session in the directory of its own
 * header and leaves the directory of the process as it is, so both count. The list stands in the agent directory or in
 * ~/.pi/agent. `~` is the home directory and `#` opens a comment line. A list, a line or a directory that stands and does
 * not read says that stops stay.
 */
export function stopsStay(ctx: Session, agentDir: () => string = getAgentDir): boolean {
  try {
    if (saidAtLoad || says(process.env.PI_STOPS_STAY)) return true;
    const lines = [agentDir(), join(homedir(), ".pi", "agent")].flatMap((dir) => (textAt(join(dir, "stops-stay-dirs.txt")) ?? "").split("\n"));
    const named = lines.map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
    if (!named.length) return false;
    const held = new Set(named.flatMap(pathsOf));
    const header = ctx.sessionManager.getHeader()?.cwd;
    const dirs = [process.cwd(), ctx.cwd, ctx.sessionManager.getCwd(), ...(header ? [header] : [])];
    return dirs.flatMap(upFrom).some((path) => held.has(path));
  } catch {
    return true;
  }
}

/**
 * The sessions with a stopped summary, by the id of their first entry. A fork keeps that id, so the list covers a session,
 * its source and each other fork of it. The word `closed` behind an id marks a stop that holds under every setting. A list
 * that stands and cannot be read covers every session.
 */
const listOf = (agentDir: string) => join(agentDir, "deep-compact-stops.txt");

export function isListed(agentDir: string, id: string | undefined, closed = false): boolean {
  try {
    const lines = id === undefined ? [] : (textAt(listOf(agentDir)) ?? "").split("\n");
    return lines.includes(`${id} closed`) || (!closed && lines.includes(id ?? ""));
  } catch {
    return true;
  }
}

export function list(agentDir: string, id: string | undefined, closed = false): void {
  if (id !== undefined) appendFileSync(listOf(agentDir), `${id}${closed ? " closed" : ""}\n`);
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
  /** A stopped request is sent once, on one model. A function is asked at each send and behind each stop. */
  stay?: boolean | (() => boolean);
  /** Asked at the same moments. It throws where the session may send no summary. */
  bar?: () => void;
  baseDelayMs?: number;
}

/**
 * A stream function that gives the first good answer to a request. The words of the request stay as they are.
 *
 * - A stop: with `stay` it ends all sending, and so does each stop that `goesAgain` does not name. Else the request goes out
 *   up to three more times on the same model, then to the next model that has room for it.
 * - An ordinary fault, such as a limit or a cut connection: up to three more times with a growing wait, then the next model.
 * - An answer that ends on its length: `TooLong`, so that the caller asks for less.
 * - Any other failure: the next model.
 *
 * Behind an abort the answer is what the model had written by then.
 */
export function sender({ stream, next = [], stay = false, bar, baseDelayMs = 2_000 }: SenderOptions): Stream {
  let test: Promise<Reads> | undefined;
  const stays = () => (typeof stay === "function" ? stay() : stay);
  const stoppedBy = (answer: AssistantMessage) => new Stopped(`the provider stopped the summary (${answer.errorMessage ?? answer.rawStopReason ?? "the model declined"})`, !goesAgain(answer));
  /** Each request that brought no summary. The word that stops stay can come later, in a wait or beside an abort, and a stop from before it counts then. */
  const ends: { answer: AssistantMessage; text: string; stop: boolean }[] = [];
  const hold = (reads: Reads) => {
    // An end in doubt is a stop only where stops stay, so it is read again. A stop remains one.
    const end = ends.find(({ answer, stop }) => stop && !goesAgain(answer)) ?? (stays() ? ends.find(({ answer, text, stop }) => stop || isStop(answer, text, reads)) : undefined);
    if (end) {
      end.stop = true;
      throw stoppedBy(end.answer);
    }
    bar?.();
  };
  return async (first, context, options) => {
    const signal = options?.signal ?? new AbortController().signal;
    const size = context.messages.reduce((sum, { content }) => sum + (typeof content === "string" ? content.length : content.reduce((n, part) => n + ("text" in part ? part.text.length : 0), 0)), 0);
    const roomy = next.filter((model) => (model.id !== first.id || model.provider !== first.provider) && (!model.contextWindow || size <= model.contextWindow * 1.2));
    let failure = new Error("no request was sent");
    test ??= wider(getAgentDir(), stays);
    const gone = new Promise<never>((_, reject) => (signal.aborted ? reject(signal.reason) : signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
    const reads = await Promise.race([test, gone]);
    // Some providers hand a stopped request to another model by themselves. Where stops stay, the request names none: neither
    // here nor behind a virtual model, whose own model pi puts in later.
    // The payload is the last thing ahead of the send, so the rules are read there again. A provider can turn a throw into an answer.
    let denied: unknown;
    const guarded = { ...options, onPayload: async (payload: unknown, model: AnyModel) => {
      const sent = (await options?.onPayload?.(payload, model)) ?? payload;
      try {
        hold(reads);
      } catch (error) {
        denied = error;
        throw error;
      }
      if (typeof sent !== "object" || sent === null || !("fallbacks" in sent) || !stays()) return sent;
      const { fallbacks: _, ...rest } = sent;
      return rest;
    } };
    for (const place of [first, ...roomy]) {
      for (let sent = 1; sent <= SENDS; sent++) {
        hold(reads);
        signal.throwIfAborted();
        const model = stays() && place.compat ? { ...place, compat: { ...place.compat, allowedFallbackModels: [] } } : place;
        const running = stream(model, context, guarded);
        const ended = Promise.resolve(running).then((answer) => answer.result());
        const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => setTimeout(() => reject(new Error("the request did not end")), GRACE_MS).unref(), { once: true }));
        const answer = await Promise.race([ended, late]).catch((error) => {
          if (denied) throw denied;
          hold(reads);
          throw error;
        });
        if (denied) throw denied;
        const text = textOf(answer);
        const stop = isStop(answer, text, reads);
        if (!stop && !signal.aborted && answer.stopReason === "stop" && text) return running;
        // A stop can come beside an abort, and it counts there too.
        ends.push({ answer, text, stop });
        hold(reads);
        if (signal.aborted) return running;
        if (stop) {
          failure = stoppedBy(answer);
          continue;
        }
        if (answer.stopReason === "length") throw new TooLong("the answer ended on length");
        failure = new Error(answer.errorMessage ?? (answer.stopReason === "stop" ? "the model returned an empty summary" : `the answer ended on ${answer.stopReason}`));
        if (!isRetryableAssistantError(answer)) break;
        if (sent < SENDS) await pause(baseDelayMs * 2 ** (sent - 1), signal);
      }
    }
    throw failure;
  };
}
