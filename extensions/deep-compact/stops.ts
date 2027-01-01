/**
 * What follows a request that brings no summary. A provider's stop on the request's content, an ordinary fault, and
 * every other failure have rules of their own, see `sender`.
 */
import { appendFileSync, closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { type AssistantMessage, isContextOverflow, isRetryableAssistantError, type Model } from "@earendil-works/pi-ai";
import { type compact, getAgentDir } from "@earendil-works/pi-coding-agent";
import { errorText, goesAgain, NAMED } from "./again.ts";
import { requestName, type Route } from "./route.ts";

export type Stream = NonNullable<Parameters<typeof compact>[7]>;
type AnyModel = Model<any>;

/**
 * What a stop does where stops do not have to stay. `again`: the request may go out again. `closed`: a provider stopped it for
 * another reason, or a model stopped it at each of its sends, and the session sends no summary any more. `doubt`: it may be a stop, so this conversation is not sent again.
 */
export type Kind = "again" | "closed" | "doubt";

/** A provider stopped the request because of its content. */
export class Stopped extends Error {
  readonly kind: Kind;
  constructor(message: string, kind: Kind = "again") {
    super(message);
    this.kind = kind;
  }
}

/** A stop from before keeps the request from being sent. It brings no new stop, so it leaves no mark. */
export class Barred extends Stopped {}

/** An extension gave back the stop of an earlier request before this one was sent. The provider that was asked stopped nothing, so the turns go on. */
export class Unsent extends Error {}

/** The answer reached the model's output limit. */
export class TooLong extends Error {}

/** The request exceeds the context window of the model, so the same text goes to no model of that size again. */
export class TooLarge extends Error {}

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
/** Words of a limit. A provider that blocks a login for a while uses one word of a stop too, and that word alone. */
const LIMITED = /\b429\b|rate.?limit|throttl|too many requests|temporar/i;
/** The name of a host that was not found, and the caller of a rejected login. A name judges no request. */
export const NAMES = /\bgetaddrinfo \w+ \S+|\bUser: \S+(?= is not authorized to perform)/gi;
/** The words that pi writes ahead of a provider's stop reason. */
const REASON = /\b(?:provider stopped with|provider finish_reason|response incomplete|native_finish_reason|interaction ended with status):? *([\w.-]+)/gi;
/** A stop reason that stands in an error text. */
const WRITTEN = /(?:(?:stop|finish)[ _-]?reasons?\W*|incomplete: *)(?=([\w.:=/-]+))/gi;
/** Sends of one request on one model: the first and three more. */
const SENDS = 4;
/** How long a request may take to end behind its abort, so that its partial text can still be read. */
const GRACE_MS = 1_000;

const textOf = (answer: AssistantMessage) => answer.content.map((part) => (part.type === "text" ? part.text : "")).join("").trim();

/** Whether an answer is a stop. `doubt`: the test failed where stops stay. Undefined: there is no word on it. */
type Reads = (answer: AssistantMessage) => boolean | "doubt" | undefined;
/** How long a file of the host may take to load. */
const LOAD_MS = 10_000;

/** What an extension file of the agent directory exports. `false` where no such file stands, undefined where it does not load. */
export async function load(agentDir: string, name: string): Promise<object | false | undefined> {
  const file = join(agentDir, "extensions", name);
  if (!existsSync(file)) return false;
  const slow = new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), LOAD_MS).unref());
  return Promise.race([import(pathToFileURL(file).href) as Promise<object>, slow]).catch(() => undefined);
}

/**
 * The stop test of `extensions/model-fallback.ts` in the agent directory, which reads more forms than STOP. Without that
 * file or that test STOP stands alone. Where the file does not load or its test throws, nobody can say what an error
 * was, so each one counts as a stop where stops stay.
 */
async function wider(agentDir: string, stays: () => boolean): Promise<Reads> {
  const doubt: Reads = ({ stopReason }) => (stopReason === "error" && stays() ? "doubt" : undefined);
  const loaded = await load(agentDir, "model-fallback.ts");
  if (loaded === false) return () => undefined;
  if (!loaded) return doubt;
  const { stopped } = loaded as { stopped?: unknown };
  if (typeof stopped !== "function") return () => undefined;
  return (answer) => {
    try {
      return stopped(answer) === true;
    } catch {
      return doubt(answer);
    }
  };
}

/** An event of a provider's stream that gives a refusal, in the two forms of OpenAI. pi hands the words of one on as an answer. */
export const refuses = (event: any): boolean =>
  String(event?.type).startsWith("response.refusal") ||
  [event?.part, ...[event?.item?.content ?? []].flat(), ...[event?.response?.output ?? []].flat().flatMap((item) => item?.content ?? [])].some((part) => part?.type === "refusal") ||
  [event?.choices ?? []].flat().some((choice) => Boolean(choice?.delta?.refusal));

/** The entry that marks a refusal in the stream of a turn. pi keeps the words of one as an answer that ended well. */
export const REFUSED = "deep-compact-refused";

/** The kind of the stop where a provider stopped the request for its content, or may have. A reason that no list here names counts too. */
function stopOf(answer: AssistantMessage, text: string, reads: Reads, refused: boolean): Kind | undefined {
  if (refused) return "closed";
  if (goesAgain(answer)) return "again";
  const said = errorText(answer);
  let unknown = /without a provider reason/i.test(said ?? "");
  const rawStopReason = answer.rawStopReason?.split(".").filter((part) => !FAULT.test(part)).join(".");
  const errorMessage = said?.replace(TRANSPORT, "cut").replace(NAMES, "a name").replace(REASON, (_, reason: string) => {
    // The period of a sentence can follow the reason.
    if (FAULT.test(reason.replace(/\.+$/, ""))) return "cut";
    unknown = true;
    return `stop_reason: ${reason}`;
  });
  const read = { ...answer, rawStopReason, errorMessage } as AssistantMessage;
  // At another end than an error the wider test reads the words alone: those of the text, and more of them in a stop reason.
  const stopReasons = [...(errorMessage ?? "").matchAll(WRITTEN)].map(([, reason]) => reason);
  const judged = [read, { ...read, stopReason: "stop", stopReasons } as AssistantMessage].map(reads);
  if (judged.includes(true)) return "closed";
  const words = `${rawStopReason} ${errorMessage}`;
  const says = (text: string) => unknown || STOP.test(text) || NAMED.test(text);
  // The words here are wider than those of the other test, so where that one reads no stop there is a doubt. So there is where a limit says `blocked`.
  if (says(words)) return judged.every((word) => word === false) || (LIMITED.test(words) && !says(words.replace(/\bblocked\b/gi, ""))) ? "doubt" : "closed";
  if (judged.includes("doubt")) return "doubt";
  // A short answer with no heading can be a model that declines in words.
  return answer.stopReason === "stop" && text.length > 0 && text.length < 1_000 && !/^#/m.test(text) ? "doubt" : undefined;
}

/**
 * The kind of the stop of a turn that no answer follows, `closed` ahead of the others. A summary would carry that turn's text.
 * A fault, an abort or a full context behind the stop is no answer, so the turns before it are read too.
 * A doubt that the host's own test reads as a stop is `closed`, and counts under every setting.
 */
export async function turnStopped(entries: readonly { type: string; message?: unknown; customType?: string }[], stays: () => boolean): Promise<Kind | undefined> {
  const reads = await wider(getAgentDir(), stays);
  let found: Kind | undefined;
  let answered = false;
  for (const { type, message, customType } of entries.toReversed()) {
    // The mark stands ahead of the turn whose stream refused, and behind the message that the turn answers.
    if (type === "custom" && customType === REFUSED) return "closed";
    if (type !== "message") continue;
    if (answered) break;
    const turn = message as AssistantMessage;
    if (turn.role !== "assistant") continue;
    if (turn.stopReason === "error" && isContextOverflow(turn)) continue;
    // A short answer is in doubt as a summary alone, so an empty text stands in for it.
    const kind = stopOf(turn, "", reads, false);
    if (kind === "closed") return kind;
    found ??= kind;
    // A provider can report success and give no answer, or thinking alone. An empty one that ends on its length is a full context.
    answered = turn.stopReason !== "error" && turn.stopReason !== "aborted" && turn.content.some((part) => part.type === "toolCall" || (part.type === "text" && part.text.trim() !== ""));
  }
  return found;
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
  // A comment, a comma or a star behind a path makes a line that names no one directory.
  if (/\s#|[,*]/.test(line)) throw new Error("the line is no whole path");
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
 * its source and each other fork of it. The word `closed` behind an id marks a stop that holds under every setting, and the id stands alone ahead of it, as every version reads it. A list
 * that stands and cannot be read covers every session.
 */
const listOf = (agentDir: string) => join(agentDir, "deep-compact-stops.txt");

export function isListed(agentDir: string, id: string | undefined, closed = false): boolean {
  try {
    const lines = id === undefined ? [] : (textAt(listOf(agentDir)) ?? "").split("\n");
    return lines.includes(closed ? `${id} closed` : (id ?? ""));
  } catch {
    return true;
  }
}

export function list(agentDir: string, id: string | undefined, kind: Kind = "again"): void {
  if (id !== undefined) appendFileSync(listOf(agentDir), `${id}\n${kind === "again" ? "" : `${id} ${kind}\n`}`);
}

/** The makers whose models stopped a summary of the session, of its source or of a fork. A version that does not know these lines passes them over. */
export function leftMakers(agentDir: string, id: string | undefined): Set<string> {
  const mark = `${id} left `;
  try {
    const lines = id === undefined ? [] : (textAt(listOf(agentDir)) ?? "").split("\n");
    return new Set(lines.filter((line) => line.startsWith(mark)).map((line) => line.slice(mark.length)));
  } catch {
    return new Set();
  }
}

export function leaveMaker(agentDir: string, id: string | undefined, maker: string): void {
  if (id === undefined || leftMakers(agentDir, id).has(maker)) return;
  try {
    appendFileSync(listOf(agentDir), `${id} left ${maker}\n`);
  } catch {
    return;
  }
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

/** The open requests of this process and the variable's value from before the first. model-fallback.ts keeps the same count under this name. */
const attempts = ((globalThis as Record<symbol, unknown>)[Symbol.for("model-fallback.attempts")] ??= { open: 0 }) as { open: number; former?: string | undefined };

/**
 * Runs one request with AWS_MAX_ATTEMPTS at 1. The AWS client sends a call that ends in a 429 or a 5xx up to three times by itself, a
 * provider's stop in such words too, and it reads this variable as it sends. The last open request puts the former value back.
 * Until then a program that another session of this process starts gets the 1 as well.
 */
async function oneTry<T>(request: () => Promise<T>): Promise<T> {
  if (attempts.open++ === 0) attempts.former = process.env.AWS_MAX_ATTEMPTS;
  process.env.AWS_MAX_ATTEMPTS = "1";
  try {
    return await request();
  } finally {
    attempts.open -= 1;
    if (attempts.open === 0) {
      if (attempts.former === undefined) delete process.env.AWS_MAX_ATTEMPTS;
      else process.env.AWS_MAX_ATTEMPTS = attempts.former;
    }
  }
}

export interface SenderOptions {
  stream: Stream;
  /** Models behind the one that a request names. */
  next?: readonly AnyModel[];
  /** A stopped request is sent once, on one model. A function is asked at each send and behind each stop. */
  stay?: boolean | (() => boolean);
  /** Asked at the same moments. It throws where the session may send no summary. */
  bar?: () => void;
  /** The way to another provider behind a stop. It goes ahead of `stay`: where the host's extension takes a stop, the request goes on. */
  route?: Route | undefined;
  baseDelayMs?: number;
  /**
   * The agent sends requests of its own meanwhile. AWS_MAX_ATTEMPTS counts for the whole process, so the variable stays as it
   * is, and a request to Bedrock ends at its first response with an error. The AWS client still repeats a call that brought
   * no response at all.
   */
  beside?: boolean;
}

/** The api of pi's adapter that sends through the AWS client. */
const AWS_API = "bedrock-converse-stream";

/**
 * A stream function that gives the first good answer to a request. The words of the request stay as they are.
 *
 * - A stop: with `stay` it ends all sending, and so does each stop of another kind than `again`. Else the request goes out
 *   up to three more times on the same model, then to the next model that has room for it.
 *   Where a model stopped it at each send and no other model answered, it is closed.
 * - A stop that `route` takes: the same request goes once to each next provider, until one answers.
 * - A model of a provider that stopped text of this session gets nothing.
 * - An ordinary fault, such as a limit or a cut connection: up to three more times with a growing wait, then the next model.
 * - An answer that ends on its length: `TooLong`, so that the caller asks for less.
 * - A request that exceeds the context window: the next model with room for it, then `TooLarge`, so that the caller sends less.
 * - Any other failure: the next model.
 *
 * Behind an abort the answer is what the model had written by then.
 */
export function sender({ stream, next = [], stay = false, bar, route, baseDelayMs = 2_000, beside = false }: SenderOptions): Stream {
  let test: Promise<Reads> | undefined;
  const stays = () => (typeof stay === "function" ? stay() : stay);
  const stoppedBy = (answer: AssistantMessage, kind: Kind) => new Stopped(`the provider stopped the summary (${errorText(answer) ?? answer.rawStopReason ?? "the model declined"})`, kind);
  /** Each request that brought no summary. The word that stops stay can come later, in a wait or beside an abort, and a stop from before it counts then. */
  const ends: { answer: AssistantMessage; text: string; refused: boolean; stop: Kind | undefined }[] = [];
  const hold = (reads: Reads) => {
    const end = ends.find(({ stop }) => stop === "closed") ?? ends.find(({ stop }) => stop === "doubt") ?? (stays() ? ends.find((each) => (each.stop ??= stopOf(each.answer, each.text, reads, each.refused))) : undefined);
    if (end?.stop) throw stoppedBy(end.answer, end.stop);
    bar?.();
  };
  return async (first, context, options) => {
    const signal = options?.signal ?? new AbortController().signal;
    const size = context.messages.reduce((sum, { content }) => sum + (typeof content === "string" ? content.length : content.reduce((n, part) => n + ("text" in part ? part.text.length : 0), 0)), 0);
    const roomy = next.filter((model) => (model.id !== first.id || model.provider !== first.provider) && (!model.contextWindow || size <= model.contextWindow * 1.2));
    // This one stands where each model is of a provider that the session has left.
    let failure: Error = new Barred("each provider that could write the summary stopped text of this session, so nothing was sent. Go on in a new session.");
    let large: TooLarge | undefined;
    /** The stop of a model that had all its sends. */
    let spent: AssistantMessage | undefined;
    let refused = false;
    test ??= wider(getAgentDir(), stays);
    const gone = new Promise<never>((_, reject) => (signal.aborted ? reject(signal.reason) : signal.addEventListener("abort", () => reject(signal.reason), { once: true })));
    const reads = await Promise.race([test, gone]);
    // Some providers hand a stopped request to another model by themselves. Where stops stay, the request names none: neither
    // here nor behind a virtual model, whose own model pi puts in later.
    // The payload is the last thing ahead of the send, so the rules are read there again. A provider can turn a throw into an answer.
    let denied: unknown;
    /** The model that a payload was made for, behind a virtual one too. */
    let made: AnyModel | undefined;
    const guarded = { ...options, onProviderStreamEvent: (event: unknown, model: AnyModel) => {
      refused ||= refuses(event);
      return options?.onProviderStreamEvent?.(event as never, model as never);
    }, onPayload: async (payload: unknown, model: AnyModel) => {
      let sent: unknown;
      try {
        sent = (await options?.onPayload?.(payload, model)) ?? payload;
        hold(reads);
      } catch (error) {
        denied = error;
        throw error;
      }
      made = model;
      if (typeof sent !== "object" || sent === null || !("fallbacks" in sent) || !stays()) return sent;
      const { fallbacks: _, ...rest } = sent;
      return rest;
    } };
    const keyOf = ({ provider, id }: AnyModel) => `${provider}/${id}`;
    const tried = new Set<string>();
    let queue = [first, ...roomy];
    let passed = false;
    /** Puts the model that the session went to ahead of the others. One that had its sends for this request gets no more of them. */
    const turn = async () => {
      const target = await Promise.race([route?.target(), gone]);
      if (target && !tried.has(keyOf(target))) queue = [target, ...queue.filter((model) => keyOf(model) !== keyOf(target))];
    };
    for (let place = queue.shift(); place; place = queue.shift()) {
      let stops = 0;
      for (let sent = 1; sent <= SENDS; sent++) {
        // Another request of this summary can have been stopped there meanwhile.
        if (route?.left(place)) {
          await turn();
          if (route.left(place)) break;
        }
        tried.add(keyOf(place));
        hold(reads);
        signal.throwIfAborted();
        const model = stays() && place.compat ? { ...place, compat: { ...place.compat, allowedFallbackModels: [] } } : place;
        refused = false;
        made = undefined;
        let running!: ReturnType<Stream>;
        const late = new Promise<never>((_, reject) => signal.addEventListener("abort", () => setTimeout(() => reject(new Error("the request did not end")), GRACE_MS).unref(), { once: true }));
        // A stream function that throws at once leaves nobody who waits for this one.
        late.catch(() => {});
        const own = new AbortController();
        const request = () => {
          running = stream(model, context, !beside ? guarded : { ...guarded, signal: AbortSignal.any([signal, own.signal]), onResponse: async (response, of) => {
            await options?.onResponse?.(response, of);
            if (response.status >= 400 && of.api === AWS_API) own.abort();
          } });
          return Promise.race([Promise.resolve(running).then((stream) => stream.result()), late]);
        };
        const ended = await (beside ? request() : oneTry(request)).catch((error) => {
          if (denied) throw denied;
          if (refused) throw new Stopped("the provider stopped the summary (a refusal in its stream)", "closed");
          hold(reads);
          throw error;
        });
        if (denied) throw denied;
        // The abort was this sender's own, and the answer holds the error of the provider.
        const answer = ended.stopReason === "aborted" && own.signal.aborted && !signal.aborted ? { ...ended, stopReason: "error" as const } : ended;
        const text = textOf(answer);
        const stop = stopOf(answer, text, reads, refused);
        if (!stop && !signal.aborted && answer.stopReason === "stop" && text) {
          if (passed) route?.finished(place, requestName(context.messages));
          return running;
        }
        const passing = refused ? undefined : route?.pass({ answer, sent: made, asked: place, request: requestName(context.messages), stop: stop !== undefined });
        if (await (signal.aborted ? passing : Promise.race([passing, gone]))) {
          passed = true;
          await turn();
          break;
        }
        // A stop can come beside an abort, and it counts there too.
        ends.push({ answer, text, refused, stop });
        hold(reads);
        if (signal.aborted) return running;
        if (stop) {
          failure = stoppedBy(answer, stop);
          if (++stops === SENDS) spent = answer;
          continue;
        }
        if (answer.stopReason === "length") throw new TooLong("the answer ended on length");
        failure = new Error(answer.errorMessage ?? (answer.stopReason === "stop" ? "the model returned an empty summary" : `the answer ended on ${answer.stopReason}`));
        if (answer.stopReason === "error" && isContextOverflow(answer)) large ??= new TooLarge(failure.message);
        if (!isRetryableAssistantError(answer)) break;
        if (sent < SENDS) await pause(baseDelayMs * 2 ** (sent - 1), signal);
      }
    }
    // No later compaction sends the words again that a model stopped at each of its sends and no other model answered.
    throw spent ? stoppedBy(spent, "closed") : (large ?? failure);
  };
}
