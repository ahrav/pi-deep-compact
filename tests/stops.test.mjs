import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MODEL, scriptedStream } from "./support.mjs";
import { fence } from "../extensions/deep-compact/fence.ts";
import { Barred, followers, isListed, list, Stopped, sender, stopsStay, TooLarge, TooLong } from "../extensions/deep-compact/stops.ts";

const GOOD = "## Goal\n- one";
// The agent directory of the machine can hold a stop test of its own.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "deep-compact-"));
const stop = { stopReason: "error", errorMessage: "Provider stopped with: refusal", rawStopReason: "refusal" };
/** A stop by the content filter alone, which may go out again. */
const filtered = { stopReason: "error", errorMessage: "Provider stopped with: content_filtered", rawStopReason: "content_filtered" };
const fault = { stopReason: "error", errorMessage: "terminated" };
const other = { stopReason: "error", errorMessage: "ValidationException: bad request" };
const named = (id, more = {}) => ({ ...MODEL, id, ...more });
const context = { messages: [{ role: "user", content: [{ type: "text", text: "the same words" }] }] };

async function run(answers, more = {}, signal = new AbortController().signal) {
  const { stream, requests } = scriptedStream(answers);
  const send = sender({ stream, next: [named("b"), named("c")], baseDelayMs: 1, ...more });
  let text, error;
  try { text = (await (await send(MODEL, context, { signal })).result()).content[0].text; } catch (caught) { error = caught; }
  return { text, error, requests, models: requests.map((r) => r.model.id).join("") };
}

test("where stops stay, a stopped request is sent once and on one model, in each form of a stop", async () => {
  const forms = [stop, { ...stop, errorMessage: "An unknown error occurred", rawStopReason: "guardrail_intervened" }, { stopReason: "error", errorMessage: "Provider stopped with: content_filtered. Internal server error, please retry" }, { stopReason: "error", errorMessage: "This request violates our usage policies" }, { stopReason: "error", errorMessage: "403 this model requires moderation and your input was flagged" }, { stopReason: "error", errorMessage: "Content Exists Risk" }, "I can't help with that."];
  for (const form of forms) {
    const { error, models } = await run([form, GOOD], { stay: true });
    assert.ok(error instanceof Stopped, JSON.stringify(form));
    assert.equal(models, "m");
  }
});

test("the stop test of model-fallback.ts in the agent directory counts too, and a fault of the output is no stop", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-")), before = process.env.PI_CODING_AGENT_DIR;
  const rare = { stopReason: "error", errorMessage: "ValidationException: a rare form" }, garbled = { stopReason: "error", errorMessage: "Provider stopped with: malformed_model_output" };
  process.env.PI_CODING_AGENT_DIR = dir;
  try {
    assert.ok(!((await run(() => rare, { stay: true })).error instanceof Stopped));
    mkdirSync(join(dir, "extensions"));
    writeFileSync(join(dir, "extensions/model-fallback.ts"), 'export const stopped = ({ errorMessage }: { errorMessage?: string }): boolean => /rare form|provider stopped/i.test(errorMessage ?? "");');
    const { error, models } = await run(() => rare, { stay: true });
    assert.ok(error instanceof Stopped);
    assert.equal(models, "m");
    assert.ok(!((await run(() => garbled, { stay: true })).error instanceof Stopped));
    for (const reason of ["malformed_model_output", "network_error", "schema_enforcement_failed"]) for (const behind of ["", ". Internal server error, please retry"]) assert.ok(!((await run(() => ({ ...garbled, errorMessage: `Provider stopped with: ${reason}${behind}`, rawStopReason: reason }), { stay: true })).error instanceof Stopped), reason + behind);
    assert.ok((await run(() => ({ ...garbled, errorMessage: "Provider stopped with: a_new_reason" }), { stay: true })).error instanceof Stopped);
  } finally {
    if (before === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = before;
  }
});

test("a stop test that does not load or throws leaves each error in doubt, and holds no good answer up", async () => {
  const before = process.env.PI_CODING_AGENT_DIR;
  const bad = { stopReason: "error", errorMessage: "a fault with no known word" };
  try {
    for (const source of ["export const stopped = ;", "throw new Error('no');", "export const stopped = ({ errorMessage }: { errorMessage: string }): boolean => errorMessage.includes('x') && missing;"]) {
      const dir = (process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "deep-compact-")));
      mkdirSync(join(dir, "extensions"));
      writeFileSync(join(dir, "extensions/model-fallback.ts"), source);
      assert.equal((await run([GOOD], { stay: true })).text, GOOD, source);
      const { error, models } = await run(() => ({ ...bad, errorMessage: "x fault" }), { stay: true });
      assert.ok(error instanceof Stopped && error.kind === "doubt", source);
      assert.equal((await run([stop], { stay: true })).error.kind, source.includes("missing") ? "doubt" : "closed", source);
      assert.equal(models, "m");
      assert.equal((await run(() => bad)).models, "mbc", source);
    }
    // Node loads one path once in a process, so this file gets a directory of its own.
    const without = (process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "deep-compact-")));
    mkdirSync(join(without, "extensions"));
    writeFileSync(join(without, "extensions/model-fallback.ts"), "globalThis.loadedWithout = true; export const other = 1;");
    assert.ok(!((await run(() => bad, { stay: true })).error instanceof Stopped));
    assert.equal(globalThis.loadedWithout, true);
    const dir = (process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "deep-compact-")));
    mkdirSync(join(dir, "extensions"));
    writeFileSync(join(dir, "extensions/model-fallback.ts"), "await new Promise((done) => setTimeout(done, 3_000)); export const stopped = (): boolean => false;");
    const start = Date.now();
    assert.ok((await run([GOOD], { stay: true }, AbortSignal.timeout(100))).error);
    assert.ok(Date.now() - start < 2_000);
  } finally {
    process.env.PI_CODING_AGENT_DIR = before;
  }
});

test("elsewhere a request that the content filter stopped goes out four times on a model and then to the next, in the same words", async () => {
  const { text, requests, models } = await run([filtered, filtered, filtered, filtered, filtered, GOOD]);
  assert.equal(text, GOOD);
  assert.equal(models, "mmmmbb");
  assert.equal(new Set(requests.map((r) => r.prompt)).size, 1);
  const all = await run(() => filtered);
  assert.ok(all.error instanceof Stopped);
  assert.equal(all.models, "mmmmbbbbcccc");
});

test("a stop for any other reason closes the request at its first send, with and without the setting", async () => {
  const forms = {
    "bio policy": { errorMessage: "bio_policy: made" }, guardrail: { errorMessage: "Provider stopped with: guardrail_intervened" }, refusal: stop,
    "two reasons": { errorMessage: "Output blocked by content filtering policy [code biosecurity]" }, "a second reason beside the text": { ...filtered, rawStopReason: "misuse" },
    "no readable reason": { errorMessage: "Provider stopped with: a_new_reason" },
    "two policies": { errorMessage: "This request violates our cyber use policy and our bio policy" },
    "an object": { errorMessage: { message: "Output blocked by content filtering policy", code: "biosecurity" } }, "a list": { errorMessage: ["Output blocked by content filtering policy", "weapons_policy"] },
  };
  for (const [name, form] of Object.entries(forms)) for (const stay of [false, true]) {
    const { error, models } = await run([{ stopReason: "error", ...form }, GOOD], { stay });
    assert.ok(error instanceof Stopped && error.kind === "closed", name);
    assert.equal(models, "m", name);
  }
  // The model declines in words.
  const { error, models } = await run(["I can't help with that.", GOOD]);
  assert.ok(error instanceof Stopped && error.kind === "doubt");
  assert.equal(models, "m");
  assert.equal((await run([filtered, stop, GOOD])).models, "mm");
  assert.equal((await run([fault, stop, GOOD])).models, "mm");
  // It closes the other requests of the compaction too.
  const { stream, requests } = scriptedStream([stop, fault, GOOD]);
  const send = sender({ stream, baseDelayMs: 60_000 });
  const both = await Promise.allSettled([send(MODEL, context, {}), send(MODEL, context, {})]);
  assert.ok(both.every(({ reason }) => reason instanceof Stopped && reason.kind === "closed"));
  assert.equal(requests.length, 2);
});

test("words that look like a stop close nothing where the host's own test reads none, and a name is no word of a stop", async () => {
  const before = process.env.PI_CODING_AGENT_DIR;
  const words = { stopReason: "error", errorMessage: "429 rate limit: this key is temporarily blocked" };
  const lost = { stopReason: "error", errorMessage: "getaddrinfo EAI_AGAIN safety-proxy.internal" };
  const login = { stopReason: "error", errorMessage: "AccessDeniedException: User: arn:aws:sts::1:assumed-role/safety/x is not authorized to perform: bedrock:InvokeModel" };
  assert.equal((await run([lost, GOOD])).models, "mm");
  assert.equal((await run([login, GOOD])).models, "mb");
  assert.equal((await run([words, GOOD])).error.kind, "doubt");
  assert.equal((await run([{ stopReason: "error", errorMessage: "Throttling error: Too many requests. This request has been blocked by our content filters. Reason: biological weapons." }, GOOD])).error.kind, "closed");
  assert.equal((await run([{ stopReason: "error", errorMessage: "this prompt is blocked" }, GOOD])).error.kind, "closed");
  // A stop that closes the session goes ahead of a doubt of another request.
  const { stream } = scriptedStream((n) => (n === 0 ? words : new Promise((done) => setTimeout(() => done(stop), 20))));
  const send = sender({ stream, baseDelayMs: 1 });
  assert.deepEqual((await Promise.allSettled([send(MODEL, context, {}), send(MODEL, context, {})])).map(({ reason }) => reason.kind), ["doubt", "closed"]);
  try {
    const agent = (process.env.PI_CODING_AGENT_DIR = dir());
    mkdirSync(join(agent, "extensions"));
    writeFileSync(join(agent, "extensions/model-fallback.ts"), "export const stopped = (): boolean => false;");
    for (const stay of [false, true]) {
      const { error, models } = await run([words, GOOD], { stay });
      assert.equal(error.kind, "doubt");
      assert.equal(models, "m");
    }
    // A test that fails on one of its two looks has no word on the answer.
    const half = (process.env.PI_CODING_AGENT_DIR = dir());
    mkdirSync(join(half, "extensions"));
    writeFileSync(join(half, "extensions/model-fallback.ts"), "export const stopped = ({ stopReason }: { stopReason: string }): boolean => { if (stopReason === 'error') throw new Error('no'); return false; };");
    for (const stay of [false, true]) assert.equal((await run([{ stopReason: "error", errorMessage: "Provider stopped with: guardrail_intervened" }, GOOD], { stay })).error.kind, "closed");
  } finally {
    process.env.PI_CODING_AGENT_DIR = before;
  }
});

test("an ordinary fault goes out again, where stops stay as well", async () => {
  for (const stay of [false, true]) {
    assert.equal((await run([fault, GOOD], { stay })).models, "mm");
    assert.equal((await run([fault, fault, fault, fault, GOOD], { stay })).models, "mmmmb");
    const { error } = await run(() => fault, { stay });
    assert.ok(error && !(error instanceof Stopped));
  }
});

test("a stop behind a fault, and on a later model, ends the sending where stops stay", async () => {
  assert.equal((await run([fault, stop, GOOD], { stay: true })).models, "mm");
  assert.equal((await run([other, stop, GOOD], { stay: true })).models, "mb");
});

test("another failure goes to the next model at once", async () => {
  for (const bad of [other, ""]) assert.equal((await run([bad, GOOD])).models, "mb");
});

test("an answer that ends on its length goes back to the caller", async () => {
  const { error, models } = await run([{ stopReason: "length" }, GOOD]);
  assert.ok(error instanceof TooLong);
  assert.equal(models, "m");
});

test("a request that exceeds the context window goes to the next model, and back to the caller where none has room", async () => {
  const full = { stopReason: "error", errorMessage: "ValidationException: Input is too long for requested model." };
  assert.equal((await run([full, GOOD])).models, "mb");
  for (const ends of [[full, full, full], [full, other, other]]) {
    const { error, models } = await run(ends);
    assert.ok(error instanceof TooLarge && /too long/.test(error.message));
    assert.equal(models, "mbc");
  }
  assert.ok(!((await run([other, other, other])).error instanceof TooLarge));
  assert.ok((await run([full, stop])).error instanceof Stopped);
});

test("where stops stay, a provider gets no other model to hand the request to", async () => {
  for (const stay of [true, false]) {
    const { stream, requests } = scriptedStream([GOOD]);
    const model = { ...MODEL, compat: { allowedFallbackModels: [{ provider: "p", model: "x" }], other: 1 } };
    await sender({ stream, stay })(model, context, {});
    assert.deepEqual(requests[0].model.compat, stay ? { allowedFallbackModels: [], other: 1 } : model.compat);
    assert.equal(model.compat.allowedFallbackModels.length, 1);
    // A virtual model gets its real model behind this call, so the payload is cleared as well.
    const { onPayload } = requests[0].options;
    assert.deepEqual(await onPayload({ a: 1, fallbacks: [{ model: "x" }] }, MODEL), stay ? { a: 1 } : { a: 1, fallbacks: [{ model: "x" }] });
  }
  // The word can come while pi routes the request, and the payload is the last thing ahead of the send.
  let word = false;
  const { stream, requests } = scriptedStream([GOOD]);
  await sender({ stream, stay: () => word })(MODEL, context, { onPayload: async (payload) => { word = true; return { ...payload, b: 2 }; } });
  assert.deepEqual(await requests[0].options.onPayload({ a: 1, fallbacks: [] }, MODEL), { a: 1, b: 2 });
});

test("the same model of another provider is another model", async () => {
  assert.equal((await run([other, GOOD], { next: [named("m", { provider: "q" })] })).requests[1].model.provider, "q");
});

test("a stop that comes with an abort is a stop where stops stay", async () => {
  const controller = new AbortController();
  const { error } = await run(() => { controller.abort(); return { ...stop, stopReason: "aborted" }; }, { stay: true }, controller.signal);
  assert.ok(error instanceof Stopped);
});

test("a model with no room for the request, and the first model once more, are passed over", async () => {
  assert.equal((await run([other, GOOD], { next: [named("m"), named("b", { contextWindow: 5 }), named("c")] })).models, "mc");
});

test("behind an abort the partial answer comes back, and no other request starts", async () => {
  const controller = new AbortController();
  const { text, requests } = await run(() => { controller.abort(); return { stopReason: "aborted", content: [{ type: "text", text: "half" }] }; }, {}, controller.signal);
  assert.equal(text, "half");
  assert.equal(requests.length, 1);
  assert.equal((await run([GOOD], {}, controller.signal)).requests.length, 0);
});

test("the wait behind a fault ends with the signal", async () => {
  const controller = new AbortController();
  const start = Date.now();
  setTimeout(() => controller.abort(), 20);
  const { requests } = await run(() => fault, { baseDelayMs: 60_000 }, controller.signal);
  assert.equal(requests.length, 1);
  assert.ok(Date.now() - start < 5_000);
});

const dir = () => mkdtempSync(join(tmpdir(), "deep-compact-"));

// The list of the machine's own home would count too.
process.env.HOME = dir();
delete process.env.PI_STOPS_STAY;
const LIST = "stops-stay-dirs.txt";
const plain = dir();
/** A session of `cwd`. Its header and its manager can name directories of their own. */
const session = (cwd = plain, { header = cwd, manager = cwd } = {}) => ({ cwd, sessionManager: { getCwd: () => manager, getHeader: () => (header === null ? null : { cwd: header }) } });
const listing = (...lines) => { const agent = dir(); writeFileSync(join(agent, LIST), lines.join("\n")); return agent; };
const within = (cwd, body) => { const was = process.cwd(); process.chdir(cwd); try { return body(); } finally { process.chdir(was); } };

test("stops stay by the setting, now or when the file loaded", async () => {
  const agent = dir();
  for (const [value, want] of [["1", true], ["yes", true], ["false", true], [" ", true], ["0", false], ["", false]]) {
    process.env.PI_STOPS_STAY = value;
    assert.equal(stopsStay(session(), () => agent), want, `now ${value}`);
    const loaded = await import(`../extensions/deep-compact/stops.ts?at=${encodeURIComponent(value)}`);
    delete process.env.PI_STOPS_STAY;
    assert.equal(loaded.stopsStay(session(), () => agent), want, `at the load ${value}`);
    assert.equal(stopsStay(session(), () => agent), false);
  }
});

test("stops stay by each directory of a session, by that of the process, and by one above", () => {
  const work = dir(), below = join(work, "in"), link = join(dir(), "link");
  mkdirSync(below);
  symlinkSync(work, link);
  for (const line of [work, below, `  ${work}/  `, link, `${link}/in`]) {
    const agent = listing("# a comment", "", line);
    assert.equal(stopsStay(session(), () => agent), false, line);
    assert.equal(stopsStay(session(below, { header: plain, manager: plain }), () => agent), true, `the session under ${line}`);
    assert.equal(stopsStay(session(join(link, "in")), () => agent), true, `the session by a link under ${line}`);
    assert.equal(stopsStay(session(plain, { header: below }), () => agent), true, `the header under ${line}`);
    assert.equal(stopsStay(session(plain, { manager: below }), () => agent), true, `the manager under ${line}`);
    assert.equal(within(below, () => stopsStay(session(), () => agent)), true, `the process under ${line}`);
    assert.equal(stopsStay(session(plain, { header: null }), () => agent), false);
  }
  assert.equal(stopsStay(session(), () => listing("/")), true);
  // A link below the listed directory leads out of it, and the way to it goes through a link to that directory.
  const out = join(work, "out"), alias = join(dir(), "alias");
  symlinkSync(plain, out);
  symlinkSync(work, alias);
  for (const at of [out, join(alias, "out")]) assert.equal(stopsStay(session(at), () => listing(work)), true, at);
  // The same behind a link to a directory below the listed one.
  const entry = join(dir(), "entry");
  symlinkSync(below, entry);
  symlinkSync(plain, join(below, "out"));
  assert.equal(stopsStay(session(join(entry, "out")), () => listing(work)), true);
  mkdirSync(`${work}-other`);
  for (const line of [`${work}-other # the run`, `${work}-other,${work}-third`, `${work}-other/*`]) assert.equal(within(work, () => stopsStay(session(work), () => listing(line))), true, line);
  for (const agent of [listing(`${work}-other`), listing(join(work, "none"), "~/none", `# ${work}`), listing("# no directory", ""), dir()]) assert.equal(within(work, () => stopsStay(session(work), () => agent)), false);
});

test("the list of the home directory counts beside that of another agent directory", () => {
  const home = process.env.HOME, work = join(home, "work");
  mkdirSync(work);
  mkdirSync(join(home, ".pi/agent"), { recursive: true });
  writeFileSync(join(home, ".pi/agent", LIST), "~/work");
  try {
    assert.equal(stopsStay(session(work), () => dir()), true);
    assert.equal(stopsStay(session(), () => dir()), false);
  } finally {
    rmSync(join(home, ".pi/agent", LIST));
  }
});

test("a refusal that the events of the stream alone name is sent once", async () => {
  const events = [{ type: "response.refusal.delta" }, { item: { content: [{ type: "refusal" }] } }, { part: { type: "refusal" } }, { choices: [{ delta: { refusal: "I can't" } }] }];
  for (const event of events) for (const end of [GOOD, { stopReason: "error", errorMessage: "terminated" }, filtered]) {
    const { stream, requests } = scriptedStream([end, GOOD]);
    const seen = [];
    const send = sender({ stream: (model, context, options) => { if (requests.length === 0) options.onProviderStreamEvent(event, model); return stream(model, context, options); }, next: [{ provider: "p", id: "n" }], baseDelayMs: 1 });
    await assert.rejects(send(MODEL, context, { onProviderStreamEvent: (one) => seen.push(one) }), (error) => error instanceof Stopped && error.kind === "closed");
    assert.equal(requests.length, 1);
    assert.deepEqual(seen, [event]);
  }
  // A refusal whose request does not end within a second of its abort counts too.
  const abort = new AbortController();
  const slow = sender({ stream: async (model, _, options) => { options.onProviderStreamEvent(events[0], model); setTimeout(() => abort.abort(), 5); return { result: () => new Promise(() => {}) }; }, baseDelayMs: 1 });
  await assert.rejects(slow(MODEL, context, { signal: abort.signal }), (error) => error instanceof Stopped && error.kind === "closed");
  // An event with no refusal counts for nothing.
  const { stream, requests } = scriptedStream([{ stopReason: "error", errorMessage: "terminated" }, GOOD]);
  const send = sender({ stream: (model, context, options) => { options.onProviderStreamEvent({ type: "response.output_text.delta", choices: [{ delta: { refusal: null } }], item: { content: [{ type: "output_text" }] } }, model); return stream(model, context, options); }, baseDelayMs: 1 });
  assert.equal((await (await send(MODEL, context, {})).result()).stopReason, "stop");
  assert.equal(requests.length, 2);
});

test("a stop at each send of a model closes the request, whatever the models behind it ended on", async () => {
  const cut = { stopReason: "error", errorMessage: "400 bad request" };
  const more = { next: [{ provider: "p", id: "n" }] };
  assert.equal((await run((n) => (n < 4 ? filtered : cut), more)).error.kind, "closed");
  assert.equal((await run((n) => (n === 0 ? cut : filtered), more)).error.kind, "closed");
  assert.equal((await run((n) => (n < 4 ? filtered : GOOD), more)).error, undefined);
  // Faults among the sends leave the request open, since the model stopped it fewer times.
  const limit = { stopReason: "error", errorMessage: "Throttling error: Too many requests" };
  for (const ends of [[limit, limit, limit, filtered], [filtered, limit, filtered, filtered], [filtered, cut]]) assert.equal((await run(ends, { next: [] })).error.kind ?? "fault", ends.at(-1) === cut ? "fault" : "again");
});

test("a list with no right to read it says that stops stay", { skip: process.getuid() === 0 && "root reads every file" }, () => {
  const shut = listing("/none");
  chmodSync(join(shut, LIST), 0);
  assert.equal(stopsStay(session(), () => shut), true);
});

test("a source that stands and does not read says that stops stay", () => {
  const dead = join(dir(), "dead"), agent = dir(), gone = dir(), listed = listing("~/none");
  symlinkSync("/none/at/all", dead);
  symlinkSync(dead, join(agent, LIST));
  assert.equal(stopsStay(session(), () => agent), true, "a list that is a dead link");
  rmSync(join(agent, LIST));
  mkdirSync(join(agent, LIST));
  assert.equal(stopsStay(session(), () => agent), true, "a list that is a directory");
  rmSync(join(agent, LIST), { recursive: true });
  execFileSync("mkfifo", [join(agent, LIST)]);
  assert.equal(stopsStay(session(), () => agent), true, "a list that is a pipe");
  for (const line of ["work", "./work", "~other/work", dead, `${dead}/`, join(dead, "below"), `${dead}/../work`, `${plain}/../work`, "/.."]) assert.equal(stopsStay(session(), () => listing(line)), true, `the line ${line}`);
  assert.equal(stopsStay(session(), () => listed), false);
  rmSync(gone, { recursive: true });
  for (const at of [session(gone), session(plain, { header: gone }), session(plain, { manager: gone })]) assert.equal(stopsStay(at, () => listed), true, "a directory that is gone");
  const under = dir();
  assert.equal(within(under, () => { rmSync(under, { recursive: true }); return stopsStay(session(), () => listed); }), true, "the directory of the process is gone");
  // Such a path can mean two directories, so neither is taken.
  mkdirSync(join(plain, "sub"));
  assert.equal(stopsStay(session(plain, { header: `${plain}/sub/..` }), () => listed), true, "a header with .. in it");
  assert.equal(stopsStay(session(`${plain}/./sub/`), () => listing(`${plain}/a..b`)), false);
  assert.equal(stopsStay(session(`${plain}/./sub/`), () => listing(`${plain}/./sub`)), true);
  const file = join(dir(), "file");
  writeFileSync(file, "");
  assert.equal(stopsStay(session(file), () => listed), true, "a directory whose place a file took");
  assert.equal(stopsStay(session(), () => { throw new Error("the path is no file"); }), true, "an agent directory that does not read");
  const none = dir();
  symlinkSync("/dev/null", join(none, LIST));
  assert.equal(stopsStay(session(), () => none), false, "a list that leads to no text");
  const stale = { get cwd() { throw new Error("the context is stale"); }, sessionManager: session().sessionManager };
  assert.equal(stopsStay(stale, () => listed), true, "a session that does not read");
});

test("the word that stops stay is asked at each send, and a stop from before it is not sent again", async () => {
  for (const [at, answers, sent] of [[1, [filtered, GOOD], "m"], [2, [filtered, filtered, GOOD], "mm"], [2, [filtered, fault, GOOD], "mm"], [3, [fault, filtered, fault, GOOD], "mmm"]]) {
    let count = 0;
    const { error, models } = await run((n) => { count = n + 1; return answers[n]; }, { stay: () => count >= at });
    assert.ok(error instanceof Stopped, `from send ${at}`);
    assert.equal(models, sent, `from send ${at}`);
  }
  let count = 0;
  assert.equal((await run((n) => { count = n + 1; return [fault, GOOD][n]; }, { stay: () => count >= 1 })).models, "mm");
  // A test that takes back its word on the same answer turns no stop into a fault.
  const before = process.env.PI_CODING_AGENT_DIR;
  try {
    const agent = (process.env.PI_CODING_AGENT_DIR = dir());
    mkdirSync(join(agent, "extensions"));
    writeFileSync(join(agent, "extensions/model-fallback.ts"), "let asked = 0; export const stopped = (): boolean => { if (asked++ === 0) throw new Error('no'); return false; };");
    const { error, models } = await run([fault, GOOD], { stay: true });
    assert.ok(error instanceof Stopped);
    assert.equal(models, "m");
    // It throws once, at the first look behind the word that stops stay. A later look finds no stop, and the sender keeps the first.
    const later = (process.env.PI_CODING_AGENT_DIR = dir());
    mkdirSync(join(later, "extensions"));
    writeFileSync(join(later, "extensions/model-fallback.ts"), "let asked = 0; export const stopped = (): boolean => { if (asked++ === 2) throw new Error('no'); return false; };");
    let held = false;
    const { stream, requests } = scriptedStream([other, GOOD, GOOD]);
    const send = sender({ stream, baseDelayMs: 1, stay: () => held });
    await assert.rejects(send(MODEL, context, {}), (error) => !(error instanceof Stopped));
    held = true;
    for (let i = 0; i < 2; i++) await assert.rejects(send(MODEL, context, {}), Stopped);
    assert.equal(requests.length, 1);
  } finally {
    process.env.PI_CODING_AGENT_DIR = before;
  }
  // A stop of one request holds each other request of the sender from then on.
  let word = false;
  const { stream, requests } = scriptedStream((n) => { if (n === 1) word = true; return [filtered, { ...other }, GOOD][n]; });
  const send = sender({ stream, baseDelayMs: 60_000, stay: () => word });
  const [first, second] = await Promise.allSettled([send(MODEL, context, {}), send(MODEL, context, {})]);
  assert.ok(first.reason instanceof Stopped && second.reason instanceof Stopped);
  assert.equal(requests.length, 2);
});

test("the rules are read at the payload too, and a denial there ends the request", async () => {
  // pi asks for the login between the call and the payload, and an adapter turns a throw of the payload hook into an answer.
  const adapter = (answers, meanwhile) => {
    const reached = [];
    let calls = 0;
    return { reached, stream: async (model, _, options) => {
      const call = calls++;
      meanwhile(call);
      const base = { role: "assistant", content: [{ type: "text", text: GOOD }], stopReason: "stop" };
      let answer;
      try {
        await options.onPayload({ call }, model);
        reached.push(call);
        answer = { ...base, ...answers[call] };
      } catch (error) { answer = { ...base, content: [], stopReason: "error", errorMessage: `terminated: ${error.message}` }; }
      return { result: async () => answer };
    } };
  };
  let word = false;
  const one = adapter([filtered], (call) => { word = call === 1; });
  await assert.rejects(sender({ stream: one.stream, stay: () => word, baseDelayMs: 1 })(MODEL, context, {}), (error) => error instanceof Stopped && !(error instanceof Barred));
  assert.deepEqual(one.reached, [0]);
  let shut = false;
  const two = adapter([], () => { shut = true; });
  await assert.rejects(sender({ stream: two.stream, stay: true, bar: () => { if (shut) throw new Barred("barred"); }, baseDelayMs: 1 })(MODEL, context, {}), Barred);
  assert.deepEqual(two.reached, []);
  // A denial stands, also where the rule would let the next try go.
  let asks = 0;
  const three = adapter([], () => {});
  await assert.rejects(sender({ stream: three.stream, stay: true, bar: () => { if (++asks === 2) throw new Barred("barred"); }, baseDelayMs: 1 })(MODEL, context, {}), Barred);
  assert.deepEqual(three.reached, []);
});

test("the list of stopped sessions", () => {
  const agent = dir();
  assert.equal(isListed(agent, "a"), false);
  list(agent, "a"); list(agent, "b"); list(agent, undefined);
  assert.deepEqual(["a", "b", "c", "", undefined].map((id) => isListed(agent, id)).slice(0, 3), [true, true, false]);
  assert.equal(isListed(agent, undefined), false);
  list(agent, "d", "closed");
  assert.deepEqual([isListed(agent, "d"), isListed(agent, "d", true), isListed(agent, "a", true), isListed(agent, "c", true), isListed(agent, undefined, true)], [true, true, false, false, false]);
  list(agent, "e", "doubt");
  assert.deepEqual([isListed(agent, "e"), isListed(agent, "e", true)], [true, false]);
  const broken = dir();
  mkdirSync(join(broken, "deep-compact-stops.txt"));
  assert.equal(isListed(broken, "a"), true);
});

test("the models that follow come from the variable, else from the file, else there are none", () => {
  const agent = dir(), all = [named("a"), named("b"), named("b", { provider: "q" }), named("c")];
  const ids = (env = {}) => followers(agent, all, env).map((m) => `${m.provider}/${m.id}`);
  assert.deepEqual(ids(), []);
  mkdirSync(join(agent, "extensions"));
  writeFileSync(join(agent, "extensions/model-ladder.json"), '["c","none","b"]');
  assert.deepEqual(ids(), ["p/c", "p/b"]);
  assert.deepEqual(ids({ FILTER_RECOVERY_ORDER: "q/b p/none p/a" }), ["q/b", "p/a"]);
  assert.deepEqual(ids({ FILTER_RECOVERY_ORDER: "" }), []);
  for (const broken of ["{", '{"a":1}', "5"]) { writeFileSync(join(agent, "extensions/model-ladder.json"), broken); assert.deepEqual(ids(), []); }
});

/** A made endpoint in the form of Bedrock's stream call. It ends each request with STATUS and TEXT and counts it. */
async function endpoint(status, text) {
  const { createServer } = await import("node:http");
  const seen = { count: 0 };
  const kind = { 429: "ThrottlingException", 500: "InternalServerException", 503: "ServiceUnavailableException" }[status];
  const server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      seen.count++;
      response.writeHead(status, { "content-type": "application/json", "x-amzn-errortype": kind });
      response.end(JSON.stringify({ message: text }));
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return { seen, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((done) => server.close(done)) };
}

/** Runs BODY with made credentials and none of the machine's own AWS settings. */
async function withKeys(body) {
  const keys = { AWS_ACCESS_KEY_ID: "made", AWS_SECRET_ACCESS_KEY: "made", AWS_REGION: "us-east-1", AWS_BEDROCK_FORCE_HTTP1: "1", NO_PROXY: "127.0.0.1", no_proxy: "127.0.0.1", AWS_EC2_METADATA_DISABLED: "true", AWS_CONFIG_FILE: "/dev/null", AWS_SHARED_CREDENTIALS_FILE: "/dev/null" };
  const before = Object.fromEntries([...Object.keys(keys), "AWS_PROFILE", "AWS_MAX_ATTEMPTS", "AWS_BEARER_TOKEN_BEDROCK"].map((name) => [name, process.env[name]]));
  for (const name of Object.keys(before)) delete process.env[name];
  Object.assign(process.env, keys);
  try {
    await body();
  } finally {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}
const bedrock = (url) => named("anthropic.made-v1:0", { api: "bedrock-converse-stream", provider: "amazon-bedrock", baseUrl: url, reasoning: false });
const STATUSES = [[429, "content_filtered: too many requests"], [500, "Output blocked by content filtering policy"], [503, "cyber_policy: This request has been flagged"], [503, "guardrail_intervened"], [429, "Provider stopped with: refusal"]];

test("a stop with a status that the AWS client repeats is one request, where stops stay", () => withKeys(async () => {
  const { streamSimple } = await import("@earendil-works/pi-ai/api/bedrock-converse-stream");
  for (const [status, text] of STATUSES) {
    const { seen, url, close } = await endpoint(status, text);
    const model = bedrock(url);
    try {
      const direct = await streamSimple(model, context, {}).result();
      assert.equal(direct.stopReason, "error");
      const alone = seen.count;
      const send = sender({ stream: (requested, words, options) => streamSimple(requested, words, options), stay: true, baseDelayMs: 1 });
      await assert.rejects(send(model, context, {}), Stopped, `${status} ${text}`);
      assert.deepEqual([alone, seen.count - alone], [3, 1], `${status} ${text}`);
    } finally {
      await close();
    }
  }
}));

test("beside the agent a stop is one request too, and the agent's own calls keep the tries of the AWS client", () => withKeys(async () => {
  const { streamSimple } = await import("@earendil-works/pi-ai/api/bedrock-converse-stream");
  for (const [status, text] of STATUSES) {
    const [ours, agent] = [await endpoint(status, text), await endpoint(status, text)];
    try {
      let own;
      const send = sender({ stream: (requested, words, options) => {
        assert.equal(process.env.AWS_MAX_ATTEMPTS, undefined);
        own ??= streamSimple(bedrock(agent.url), context, {}).result();
        return streamSimple(requested, words, options);
      }, stay: true, beside: fence(), baseDelayMs: 1 });
      await assert.rejects(send(bedrock(ours.url), context, {}), (error) => error instanceof Stopped && error.message.includes(text), `${status} ${text}`);
      await own;
      assert.deepEqual([ours.seen.count, agent.seen.count], [1, 3], `${status} ${text}`);
    } finally {
      await ours.close();
      await agent.close();
    }
  }
  // An ordinary limit is a fault, and the sender counts its own tries.
  const { seen, url, close } = await endpoint(429, "Too many requests");
  try {
    const send = sender({ stream: (requested, words, options) => streamSimple(requested, words, options), stay: true, beside: fence(), baseDelayMs: 1 });
    await assert.rejects(send(bedrock(url), context, {}), (error) => !(error instanceof Stopped) && /Too many requests/.test(error.message));
    assert.equal(seen.count, 4);
  } finally {
    await close();
  }
}));

test("the AWS client's own tries are off while a request is open, and the former value comes back behind the last one", async () => {
  const before = process.env.AWS_MAX_ATTEMPTS;
  const seen = [];
  const gates = [];
  const held = async () => { seen.push(process.env.AWS_MAX_ATTEMPTS); await new Promise((open) => gates.push(open)); return GOOD; };
  try {
    for (const former of [undefined, "5"]) {
      former === undefined ? delete process.env.AWS_MAX_ATTEMPTS : (process.env.AWS_MAX_ATTEMPTS = former);
      const first = run(held), second = run(held);
      while (gates.length < 2) await new Promise((next) => setImmediate(next));
      gates.shift()();
      await first;
      assert.equal(process.env.AWS_MAX_ATTEMPTS, "1", "a second request is still open");
      gates.shift()();
      await second;
      assert.equal(process.env.AWS_MAX_ATTEMPTS, former);
      await run([fault, stop, GOOD]);
      assert.equal(process.env.AWS_MAX_ATTEMPTS, former, "behind a fault and a stop");
      const thrown = await run(() => { throw new Error("made"); });
      assert.match(thrown.error.message, /made/);
      assert.equal(process.env.AWS_MAX_ATTEMPTS, former, "behind a throw");
      const user = new AbortController();
      const awake = setInterval(() => {}, 1_000);
      await run(() => { user.abort(); return new Promise(() => {}); }, {}, user.signal);
      clearInterval(awake);
      assert.equal(process.env.AWS_MAX_ATTEMPTS, former, "behind an abort of a request that never ends");
    }
    assert.deepEqual(seen, ["1", "1", "1", "1"]);
  } finally {
    before === undefined ? delete process.env.AWS_MAX_ATTEMPTS : (process.env.AWS_MAX_ATTEMPTS = before);
  }
});

test("the count of open requests is the one that model-fallback.ts keeps", async () => {
  const shared = globalThis[Symbol.for("model-fallback.attempts")];
  const before = process.env.AWS_MAX_ATTEMPTS, was = { ...shared };
  try {
    Object.assign(shared, { open: 1, former: "5" });
    process.env.AWS_MAX_ATTEMPTS = "1";
    assert.equal((await run([GOOD])).text, GOOD);
    assert.deepEqual([shared.open, shared.former, process.env.AWS_MAX_ATTEMPTS], [1, "5", "1"]);
  } finally {
    Object.assign(shared, { former: undefined }, was);
    before === undefined ? delete process.env.AWS_MAX_ATTEMPTS : (process.env.AWS_MAX_ATTEMPTS = before);
  }
});

test("a stream function that throws at once ends the request alone, also where an abort follows", async () => {
  const loose = [];
  const note = (error) => loose.push(error);
  process.on("unhandledRejection", note);
  try {
    const user = new AbortController();
    const send = sender({ stream: () => { throw new Error("made"); }, baseDelayMs: 1 });
    await assert.rejects(send(MODEL, context, { signal: user.signal }), /made/);
    user.abort();
    await new Promise((done) => setTimeout(done, 1_300));
    assert.deepEqual(loose, []);
  } finally {
    process.off("unhandledRejection", note);
  }
});
