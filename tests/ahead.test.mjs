import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock, test } from "node:test";
import { buildSessionProjection, convertToLlm, SessionManager } from "@earendil-works/pi-coding-agent";
import { assistant, bedrockPayload, MODEL, result, scriptedStream, usage, user } from "./support.mjs";
import { extendsPayload } from "../extensions/deep-compact/ahead.ts";
import deepCompact from "../extensions/deep-compact/index.ts";

const TOOLS = [{ name: "bash", description: "runs a command", parameters: { type: "object", properties: { command: { type: "string" } } } }];
const PROMPT = { role: "system", content: "THE PROMPT", toolsAdded: TOOLS, timestamp: 0 };
/** What an adapter makes of a request: the marks for the cache stand behind the last user message, as pi's adapters set them. */
const payloadOf = ({ messages }) => ({
  model: "m", system: messages[0].content, tools: messages[0].toolsAdded,
  messages: messages.slice(1).map(({ role, content }, i, all) => ({ role, content, ...(i === all.length - 1 && { cache_control: { type: "ephemeral" } }) })),
});
const said = (messages, role) => messages.filter((m) => m.role === role).map((m) => (typeof m.content === "string" ? m.content : m.content.map((b) => b.text ?? "").join(""))).join("\n");
const isLive = ({ context }) => context.messages[0].content === PROMPT.content;
/** The first word of the stretch that a request asks about. */
const stretchOf = ({ prompt }) => (/<first-words>\n(\w+)/.exec(prompt) ?? /\[User\]: (\w+)/.exec(prompt))?.[1];
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise((next) => setImmediate(next)); };

/** A session in pi's own session manager, with the extension's handlers and a scripted model behind it. */
function world(config, answers, { window = 400_000, reserveTokens = 40_000, enabled = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-"));
  process.env.PI_CODING_AGENT_DIR = process.env.HOME = dir;
  writeFileSync(join(dir, "deep-compact.json"), JSON.stringify({ ahead: true, ...config }));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({ compaction: { enabled, reserveTokens, keepRecentTokens: 20_000 } }));
  const manager = SessionManager.inMemory(dir);
  manager.appendMessage(PROMPT);
  const handlers = {}, asks = {}, paid = [], notes = [];
  const pi = {
    on: (name, handler) => { (handlers[name] ??= []).push(handler); },
    events: { on: (name, handler) => { asks[name] = handler; }, emit: (name, ask) => asks[name]?.(ask) },
    appendEntry: (type, data) => { manager.appendCustomEntry(type, JSON.parse(JSON.stringify(data))); },
    appendUsage: (record) => paid.push(record), getThinkingLevel: () => "medium",
  };
  deepCompact(pi);
  const { stream, requests } = scriptedStream((index, prompt, signal) => answers(index, { ...requests[index] }, signal));
  const model = { ...MODEL, contextWindow: window };
  const state = { tokens: 0, prompt: PROMPT.content, sent: (payload) => payload, begins: true, used: { input: 4, cacheRead: 325_000 } };
  const ctx = {
    model, cwd: dir, sessionManager: manager, getContextUsage: () => ({ tokens: state.tokens, contextWindow: window }), isProjectTrusted: () => true, getSystemPrompt: () => state.prompt,
    ui: { notify: (text) => notes.push(text), setStatus: () => {} },
    modelRegistry: { find: () => undefined, getAvailable: () => [], streamSimple: async (requested, context, options) => {
      const messages = context.messages[0].role === "system" ? context.messages : [{ role: "system", content: "" }, ...context.messages];
      try { await options.onPayload?.(payloadOf({ messages }), requested); } catch (error) { return { result: async () => ({ role: "assistant", content: [], stopReason: "error", errorMessage: error.message, usage: usage(0) }) }; }
      const answer = stream(requested, context, options);
      if (state.begins) await options.onProviderStreamEvent?.({ type: "begin" }, requested);
      return answer;
    } },
  };
  const emit = async (name, event) => { let out; for (const handler of handlers[name] ?? []) out = (await handler({ type: name, ...event }, ctx)) ?? out; return out; };
  /** One turn of the agent: a request with all that stands so far, then what the turn adds. */
  const turn = async (messages, tokens, more = {}) => {
    const entries = () => buildSessionProjection(manager.getBranch());
    await emit("context", { messages: [] });
    await emit("before_provider_request", { payload: state.sent(payloadOf({ messages: convertToLlm(entries().messages) })) });
    for (const message of messages) manager.appendMessage(message);
    state.tokens = tokens;
    const { entries: contextEntries, messages: contextMessages } = entries();
    const out = await emit("turn_end", { outcome: "completed", entries: [], continue: false, message: { ...messages.at(-1), usage: { ...usage(0), ...state.used } }, toolResults: [], context: { contextEntries, contextMessages, llmMessages: convertToLlm(contextMessages), pendingMessages: [], canContinue: true }, ...more });
    await settle();
    return out;
  };
  const compact = (more = {}) => emit("session_before_compact", { branchEntries: manager.getBranch(), reason: "threshold", willRetry: false, signal: new AbortController().signal, preparation: prepare(manager.getBranch()), ...more });
  const customs = (type) => manager.getBranch().filter((entry) => entry.type === "custom" && entry.customType === type).map(({ data }) => data);
  return { manager, handlers, asks, emit, turn, compact, requests, paid, notes, customs, ctx, state };
}

const { prepareCompaction } = await import(new URL("../node_modules/@earendil-works/pi-coding-agent/dist/core/compaction/compaction.js", import.meta.url).href);
const prepare = (branch) => prepareCompaction(branch, { enabled: true, reserveTokens: 40_000, keepRecentTokens: 20_000 });

/** A round of the session with about 98,000 characters as the writer gets them: two of them make a segment. */
const round = (label) => [user(`${label} ${"x".repeat(88_000)}`), assistant("", [`c-${label}`]), result(`${"tool line\n".repeat(1_000)}end of ${label}`, `c-${label}`), assistant(`answer ${label}`)];
const NOTE = (label) => `## Goal\n- notes on ${label}\n\n## Progress\n- done`;
const answer = (_, request) => NOTE(stretchOf(request));

test("with the switch off no handler runs at a turn", () => {
  assert.deepEqual(Object.keys(world({ ahead: false }, answer).handlers), ["provider_stream_event", "session_before_compact"]);
});

/** Plays rounds up to LAST tokens. The threshold is 360,000 tokens, and the work begins 40,000 ahead of it. */
async function fill(w, labels = ["A", "B", "C", "D", "E", "F", "G"], last = 325_000) {
  for (const [i, label] of labels.entries()) assert.equal(await w.turn(round(label), i === labels.length - 1 ? last : 60_000 + 40_000 * i), undefined);
}
/** One stretch of two rounds, and a round behind the cut. */
const SHORT = ["A", "B", "C"];

test("close to the threshold the summary is written behind the agent's own conversation, and the end of a turn puts it in place", async () => {
  const w = world({}, answer);
  await fill(w, ["A", "B", "C", "D", "E", "F"], 319_000);
  assert.equal(w.requests.length, 0, "a session that ends here pays for no notes");
  assert.equal(await w.turn(round("G"), 325_000), undefined);
  assert.deepEqual(w.requests.map(stretchOf), ["A", "C", "E"]);
  for (const request of w.requests) {
    assert.ok(isLive(request));
    assert.deepEqual(request.context.messages[0].toolsAdded, TOOLS);
    assert.deepEqual([request.options.reasoning, request.options.sessionId, request.options.cacheRetention, request.options.disableContinuation], ["medium", w.manager.getSessionId(), undefined, true]);
    assert.ok(said(request.context.messages.slice(-1), "user").includes("Keep the rules of the work complete."));
  }
  assert.ok(w.requests[0].prompt.includes(`answer B\n</last-words>`));
  const other = { type: "custom", customType: "of-another-extension" };
  const { entries, ...rest } = await w.turn(round("H"), 330_000, { entries: [other] });
  assert.deepEqual(rest, {});
  assert.deepEqual(entries[0], other);
  const [, draft] = entries;
  assert.equal(draft.type, "compaction");
  assert.deepEqual(draft.details.parts, [NOTE("A"), NOTE("C"), NOTE("E")]);
  // The messages from the cut on stay word for word, those of the turn that ended meanwhile too.
  const branch = w.manager.getBranch(), first = branch.findIndex((entry) => entry.id === draft.firstKeptEntryId);
  assert.ok(said(branch.slice(0, first).flatMap((e) => e.message ?? []), "user").includes("F ") && said(branch.slice(first).flatMap((e) => e.message ?? []), "user").includes("H "));
  assert.equal(w.requests.length, 3);
  assert.match(w.notes.at(-1), /ready ahead of time/);
  assert.deepEqual(w.paid, [], "the cost stands in the entry of the summary");
  // pi appends the draft, and the next cycle asks for nothing that the summary holds.
  w.manager.appendCompaction(draft.summary, draft.firstKeptEntryId, 330_000, draft.details, true, draft.usage);
  assert.equal(await w.turn(round("I"), 100_000), undefined);
  await w.turn(round("J"), 325_000);
  assert.equal(stretchOf(w.requests[3]), "G");
});

test("a compaction that comes first waits for the summary on its way, and a compaction by hand takes the finished notes", async () => {
  for (const reason of ["threshold", "overflow", "manual"]) {
    let open;
    const gate = new Promise((done) => { open = done; });
    const w = world({}, async (_, request) => { if (stretchOf(request) === "E" && isLive(request)) await gate; return NOTE(stretchOf(request)); });
    await fill(w);
    const pending = w.compact({ reason });
    await settle();
    open();
    const { compaction } = await pending;
    assert.deepEqual(compaction.details.parts, [NOTE("A"), NOTE("C"), NOTE("E")]);
    // By hand the span is pi's own, and the last stretch goes out by itself.
    assert.deepEqual(w.requests.map(isLive), reason === "manual" ? [true, true, true, false] : [true, true, true], reason);
    if (reason === "manual") assert.ok(w.requests[2].options.signal.aborted);
  }
});

test("a summary that is ready does not stand for a conversation that changed, or for a long one behind its cut", async () => {
  const until = async () => { const w = world({}, answer); await fill(w); return w; };
  const edited = await until();
  edited.manager.appendContextEdit(edited.manager.getBranch()[1].id, { content: "A was replaced" });
  assert.equal(await edited.turn(round("H"), 335_000), undefined);
  assert.equal(edited.paid[0].kind, "deep-compact");
  // Only the stretch that changed, and what came behind the last one, go out again.
  assert.ok(edited.requests.slice(3).every((request) => !["C"].includes(stretchOf(request))));
  const grown = await until();
  assert.equal(await grown.turn([user("z".repeat(600_000)), assistant("done")], 345_000), undefined);
  const other = await until();
  assert.equal(await other.turn(round("H"), 335_000, { entries: [{ type: "compaction", summary: "of another extension", firstKeptEntryId: null }] }), undefined);
});

test("where the cache does not hold the conversation, a stretch goes out by itself", async () => {
  const plain = async (change) => {
    const w = world({}, answer);
    change(w);
    await fill(w, SHORT);
    assert.deepEqual(w.requests.map(stretchOf), ["A"]);
    return isLive(w.requests[0]);
  };
  assert.equal(await plain(() => {}), true);
  // A provider that reports no use of a cache would bill the whole conversation for each stretch.
  assert.equal(await plain((w) => { w.state.used = { input: 325_000 }; }), false);
  assert.equal(await plain((w) => { w.state.used = { input: 300_000, cacheRead: 25_000 }; }), false);
  // The first turn behind a pause writes the cache anew.
  assert.equal(await plain((w) => { w.state.used = { input: 4, cacheWrite: 325_000 }; }), true);
  // Another extension changes each payload of the agent on its way out.
  assert.equal(await plain((w) => { w.state.sent = (payload) => ({ ...payload, tools: [] }); }), false);
  assert.equal(await plain((w) => { w.state.sent = (payload) => ({ ...payload, messages: payload.messages.map((m) => ({ ...m, extra: 1 })) }); }), false);
  // A prompt that replaces the one of the session for a run is part of the conversation that was sent.
  const forced = world({}, answer);
  forced.state.prompt = "ANOTHER PROMPT";
  forced.state.sent = (payload) => ({ ...payload, system: "ANOTHER PROMPT" });
  await fill(forced, SHORT);
  assert.equal(forced.requests.length, 1);
  assert.equal(forced.requests[0].context.messages[0].content, "ANOTHER PROMPT");
});

test("an answer that calls a tool goes on with the work: it is no note, and it is no stop either", async () => {
  const turn = { stopReason: "toolUse", content: [{ type: "toolCall", id: "t", name: "bash", arguments: {} }] };
  const w = world({}, (_, request) => (isLive(request) ? turn : answer(_, request)));
  await fill(w, SHORT);
  assert.deepEqual(w.requests.map(isLive), [true, false]);
  assert.deepEqual((await w.turn(round("D"), 335_000)).entries[0].details.parts, [NOTE("A")]);
  assert.deepEqual(w.customs("compaction-cap"), []);
});

test("a short answer with no heading may decline in any words, so its stretch is sent once and the session stops asking", async () => {
  for (const text of ["This falls outside what I am permitted to help with.", "I must stop here. This request is not something I will assist with.", "Continuing with the next file now."]) {
    const w = world({}, () => text);
    await fill(w, SHORT);
    await w.turn(round("D"), 335_000);
    assert.deepEqual(w.requests.map(isLive), [true], text);
    assert.deepEqual(w.customs("compaction-cap").map(({ stop, kind }) => [stop, kind]), [[true, "doubt"]]);
    const { compaction } = await w.compact();
    assert.throws(() => compaction.summary, /is not sent again/);
    assert.equal(w.requests.length, 1);
    const id = w.manager.getBranch()[0].id;
    assert.equal(readFileSync(join(process.env.PI_CODING_AGENT_DIR, "deep-compact-stops.txt"), "utf8"), `${id}\n${id} doubt\n`);
  }
});

const STOPPED = { ...assistant(""), stopReason: "error", errorMessage: "Provider stopped with: content_filtered", rawStopReason: "content_filtered" };

test("behind a turn that the provider stopped, the work beside the agent sends nothing more and puts nothing in place", async () => {
  // How the requests end that were out as the turn stopped. Each of these sent its stretch once more by itself.
  const faults = [/stopped a turn that no answer follows/, []];
  for (const [late, [says, marks]] of [
    [{ stopReason: "error", errorMessage: "ValidationException: bad request" }, faults], [`## Goal\n${"x".repeat(20)}`, faults], [NOTE("late"), faults],
    // A short text may be a stop of its own, so it closes the summaries of the session.
    ["Going on with the next file.", [/is not sent again/, [[true, "doubt"]]]],
  ]) {
    const open = [];
    const w = world({}, (_, request) => new Promise((done) => open.push(() => done(isLive(request) ? late : answer(_, request)))));
    await fill(w);
    assert.deepEqual(w.requests.map(isLive), [true, true, true]);
    await w.turn([STOPPED], 326_000, { outcome: "error" });
    open.splice(0).forEach((end) => end());
    await settle();
    await w.turn([user("go on"), STOPPED], 327_000, { outcome: "error" });
    assert.equal(w.requests.length, 3);
    const { compaction } = await w.compact();
    assert.throws(() => compaction.summary, says);
    assert.equal(w.requests.length, 3);
    assert.deepEqual(w.customs("compaction-cap").map(({ stop, kind }) => [stop, kind]), marks);
  }
});

test("a stopped turn bars a request that is about to go out, ahead of the end of that turn", async () => {
  const open = [];
  const w = world({}, (_, request) => new Promise((done) => open.push(() => done(isLive(request) ? { stopReason: "error", errorMessage: "ValidationException: bad request" } : answer(_, request)))));
  await fill(w);
  // The session holds the stopped message, and the event of the turn's end has not come yet.
  w.manager.appendMessage(STOPPED);
  open.splice(0).forEach((end) => end());
  await settle();
  assert.equal(w.requests.length, 3);
});

const FAULT = { stopReason: "error", errorMessage: "ValidationException: bad request" };

test("while the agent waits for its own answer no request leaves beside it, and a tool's start or the turn's end lets it go", async () => {
  for (const go of [
    async (w) => { w.manager.appendMessage(assistant("", ["c-Z"])); await w.emit("tool_execution_start", { toolCallId: "c-Z", toolName: "bash", args: {} }); },
    (w) => w.emit("turn_end", { outcome: "completed", entries: [], message: assistant("ok"), toolResults: [], context: { contextEntries: [], contextMessages: [], llmMessages: [] } }),
    (w) => w.emit("agent_settled", { aborted: false }),
  ]) {
    const open = [];
    const w = world({}, (_, request) => (isLive(request) ? new Promise((done) => open.push(() => done(FAULT))) : answer(_, request)));
    await fill(w);
    assert.deepEqual(w.requests.map(isLive), [true, true, true]);
    await w.emit("context", { messages: [] });
    open.splice(0).forEach((end) => end());
    await settle();
    // A tool of an earlier answer that calls another tool says nothing of the request that is out.
    await w.emit("tool_execution_start", { toolCallId: "nested", toolName: "bash", args: {} });
    await settle();
    assert.equal(w.requests.length, 3);
    await go(w);
    await settle();
    assert.deepEqual(w.requests.slice(3).map(isLive), [false, false, false]);
  }
});

test("a stop that pi has not written into the session yet lets no request out", async () => {
  const open = [];
  const w = world({}, (_, request) => (isLive(request) ? new Promise((done) => open.push(() => done(FAULT))) : answer(_, request)));
  await fill(w);
  await w.emit("context", { messages: [] });
  // The answer is known here, and the handlers of other extensions hold it up.
  open.splice(0).forEach((end) => end());
  await settle();
  assert.equal(w.requests.length, 3);
  await w.turn([STOPPED], 326_000, { outcome: "error" });
  assert.equal(w.requests.length, 3);
  assert.deepEqual(w.customs("compaction-cap"), []);
});

test("the agent's request waits for the notes that are about to leave", async () => {
  const w = world({}, () => new Promise(() => {}));
  await fill(w, ["A", "B", "C", "D", "E"], 60_000);
  assert.equal(w.requests.length, 0);
  // The end of the turn begins the work, and the agent goes on at once.
  const order = [];
  const { streamSimple } = w.ctx.modelRegistry;
  w.ctx.modelRegistry.streamSimple = (...words) => { order.push("note"); return streamSimple(...words); };
  const entries = buildSessionProjection(w.manager.getBranch());
  w.state.tokens = 325_000;
  await w.emit("turn_end", { outcome: "completed", entries: [], message: { ...assistant("ok"), usage: { ...usage(0), ...w.state.used } }, toolResults: [], context: { contextEntries: entries.entries, contextMessages: entries.messages, llmMessages: convertToLlm(entries.messages) } });
  await w.emit("context", { messages: [] });
  order.push("agent");
  await settle();
  assert.deepEqual(order, ["note", "note", "agent"]);
  assert.equal(w.requests.length, 2);
});

test("the agent's request waits too while the work beside it has only begun", async () => {
  const w = world({}, () => new Promise(() => {}));
  await fill(w, ["A", "B", "C", "D", "E"], 60_000);
  // The host's stop test takes a while to load, so no request is counted yet.
  mkdirSync(join(process.env.PI_CODING_AGENT_DIR, "extensions"));
  writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "extensions/model-fallback.ts"), "await new Promise((next) => setTimeout(next, 60)); export const stopped = () => false;");
  const entries = buildSessionProjection(w.manager.getBranch());
  w.state.tokens = 325_000;
  await w.emit("turn_end", { outcome: "completed", entries: [], message: { ...assistant("ok"), usage: { ...usage(0), ...w.state.used } }, toolResults: [], context: { contextEntries: entries.entries, contextMessages: entries.messages, llmMessages: convertToLlm(entries.messages) } });
  assert.equal(w.requests.length, 0);
  await w.emit("context", { messages: [] });
  assert.equal(w.requests.length, 2);
});

for (const reason of ["manual", "threshold", "overflow"]) {
  test(`a ${reason} compaction does not race a summary still opening its gate`, async () => {
    const w = world({}, () => STOPPED);
    w.state.used = { input: 325_000 };
    await fill(w, SHORT, 60_000);
    let started, release;
    const loading = new Promise((done) => { started = done; });
    const waiting = new Promise((done) => { release = done; });
    globalThis.openingGateInTest = () => { started(); return waiting; };
    mkdirSync(join(process.env.PI_CODING_AGENT_DIR, "extensions"));
    writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "extensions/model-fallback.ts"), "await globalThis.openingGateInTest(); export const stopped = () => false;");
    try {
      const entries = buildSessionProjection(w.manager.getBranch());
      w.state.tokens = 325_000;
      await w.emit("turn_end", { outcome: "completed", entries: [], message: { ...assistant("ok"), usage: { ...usage(0), ...w.state.used } }, toolResults: [], context: { contextEntries: entries.entries, contextMessages: entries.messages, llmMessages: convertToLlm(entries.messages) } });
      await loading;
      const pending = w.compact({ reason });
      await settle();
      release();
      const { compaction } = await pending;
      await settle();
      assert.throws(() => compaction.summary, /provider stopped the summary/);
      const requests = w.requests.map(({ context }) => JSON.stringify(context.messages.map(({ timestamp, ...message }) => message)));
      assert.equal(new Set(requests).size, 1);
      assert.equal(requests.length, 1);
    } finally { release(); delete globalThis.openingGateInTest; }
  });
}

test("notes that do not begin in time are ended ahead of the agent's request, and after two such tries no more are made", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = world({}, () => new Promise(() => {}));
    w.state.begins = false;
    await fill(w, SHORT);
    for (const tries of [1, 2]) {
      assert.equal(w.requests.length, tries);
      const agent = w.emit("context", { messages: [] });
      await settle();
      mock.timers.tick(29_000);
      await settle();
      assert.equal(w.requests.at(-1).options.signal.aborted, false);
      mock.timers.tick(1_000);
      await agent;
      assert.equal(w.requests.at(-1).options.signal.aborted, true);
      // A request that ignores its end gives its place back a second later. No note goes out until the agent has its answer.
      mock.timers.tick(1_000);
      await settle();
      assert.equal(w.requests.length, tries);
      await w.turn([user("go on"), assistant("ok")], 326_000 + tries);
    }
    assert.equal(w.requests.length, 2);
  } finally {
    mock.timers.reset();
  }
});

test("the time that a request waits for the agent does not count for the time limit", async () => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  try {
    const open = [];
    const w = world({}, (_, request) => (isLive(request) ? new Promise((done) => open.push(() => done(FAULT))) : answer(_, request)));
    await fill(w);
    await w.emit("context", { messages: [] });
    open.splice(0).forEach((end) => end());
    await settle();
    // An answer of the agent that takes longer than the whole summary may.
    for (let i = 0; i < 10; i++) {
      mock.timers.tick(60_000);
      await settle();
    }
    assert.equal(w.requests.length, 3);
    w.manager.appendMessage(assistant("", ["c-Z"]));
    await w.emit("tool_execution_start", { toolCallId: "c-Z", toolName: "bash", args: {} });
    await settle();
    assert.deepEqual(w.requests.slice(3).map(isLive), [false, false, false]);
    const out = await w.turn(round("G"), 335_000);
    assert.deepEqual(out.entries[0].details.parts, ["A", "C", "E"].map(NOTE));
  } finally {
    mock.timers.reset();
  }
});

test("a bar from work that ended does not end the work behind it", async () => {
  const open = [];
  const w = world({}, () => new Promise((done) => open.push(() => done(FAULT))));
  await fill(w);
  // One request meets the bar. The others do not end, so the work ends a second later, behind the start of the next one.
  w.manager.appendMessage(STOPPED);
  open[0]();
  await settle();
  await w.turn([STOPPED], 326_000, { outcome: "error" });
  assert.equal(w.requests.length, 3);
  await w.turn(round("G"), 327_000);
  const second = w.requests.slice(3);
  assert.ok(second.length > 0);
  await new Promise((next) => setTimeout(next, 1_700));
  assert.ok(second.every(({ options }) => !options.signal.aborted));
});

test("behind a stopped turn a compaction does not wait for the work beside the agent", async () => {
  const w = world({}, () => new Promise(() => {}));
  await fill(w, SHORT);
  w.manager.appendMessage(STOPPED);
  const { compaction } = await w.compact();
  assert.throws(() => compaction.summary, /stopped a turn that no answer follows/);
  assert.equal(w.requests.length, 1);
});

test("a fork's mark that comes while a compaction waits for the summary bars it, and the cost is recorded", async () => {
  let done;
  const w = world({}, (_, request) => new Promise((end) => { done = () => end(answer(_, request)); }));
  await fill(w, SHORT);
  const compaction = w.compact();
  await settle();
  writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "deep-compact-stops.txt"), `${w.manager.getBranch()[0].id}\n`);
  done();
  const out = await compaction;
  assert.throws(() => out.compaction.summary, /is not sent again/);
  assert.equal(w.requests.length, 1);
  assert.equal(w.paid.length, 1);
});

test("the end of a turn that the provider stopped ends the requests that are out", async () => {
  const signals = [];
  const w = world({}, (_index, _request, signal) => { signals.push(signal); return new Promise(() => {}); });
  await fill(w);
  assert.deepEqual(signals.map(({ aborted }) => aborted), [false, false, false]);
  await w.turn([STOPPED], 326_000, { outcome: "error" });
  assert.deepEqual(signals.map(({ aborted }) => aborted), [true, true, true]);
});

test("a summary that is ready as the provider stops a turn is not put in place, and its cost is recorded", async () => {
  for (const next of ["turn", "compaction"]) {
    const w = world({}, answer);
    await fill(w, SHORT);
    const sent = w.requests.length;
    assert.ok(sent > 0);
    if (next === "turn") assert.equal(await w.turn([user("D"), STOPPED], 335_000, { outcome: "error" }), undefined);
    else for (const message of [user("D"), STOPPED]) w.manager.appendMessage(message);
    const { compaction } = await w.compact();
    assert.throws(() => compaction.summary, /stopped a turn that no answer follows/, next);
    assert.equal(w.requests.length, sent);
    assert.equal(w.paid.length, 1);
  }
});

test("an answer behind a stopped turn lets the work begin again", async () => {
  const w = world({}, answer);
  await fill(w, SHORT.slice(0, 2), 60_000);
  await w.turn([user("C"), STOPPED], 325_000, { outcome: "error" });
  assert.equal(w.requests.length, 0);
  await w.turn(round("D"), 326_000);
  assert.ok(w.requests.length > 0);
});

test("a stop beside the agent leaves its mark, and nothing of the session goes out behind it", async () => {
  const stop = { stopReason: "error", errorMessage: "Provider stopped with: content_filtered", rawStopReason: "content_filtered" };
  for (const end of [stop, { ...stop, errorMessage: "Provider stopped with: refusal", rawStopReason: "refusal" }, "I'm sorry, I can't help with that."]) {
    const w = world({}, () => end);
    await fill(w, SHORT);
    await w.turn(round("D"), 335_000);
    assert.equal(w.requests.length, 1);
    assert.deepEqual(w.customs("compaction-cap").map(({ stop: stopped, tokens }) => [stopped, tokens]), [[true, 325_000]]);
    const { compaction } = await w.compact();
    assert.throws(() => compaction.summary, /is not sent again/);
    assert.equal(w.requests.length, 1);
  }
});

test("a fault beside the agent is tried again behind a later turn, twice at most, and holds no compaction back", async () => {
  const w = world({}, (_, request) => (stretchOf(request) === "C" ? { stopReason: "error", errorMessage: "ValidationException: bad request" } : answer(_, request)));
  await fill(w, ["A", "B", "C", "D", "E"]);
  // A stretch goes out behind the conversation, and then by itself.
  assert.deepEqual(w.requests.map((request) => [stretchOf(request), isLive(request)]), [["A", true], ["C", true], ["C", false]]);
  for (let i = 0; i < 4; i++) await w.turn([user("go on"), assistant("ok")], 326_000 + i);
  assert.deepEqual(w.requests.slice(3).map(stretchOf), ["C", "C"], "the note on A is held");
  assert.deepEqual(w.customs("compaction-cap"), []);
});

test("an abort of the agent ends the work beside it", async () => {
  for (const end of [(w) => w.turn([assistant("half")], 326_000, { outcome: "aborted" }), (w) => w.emit("agent_settled", { aborted: true }), (w) => w.emit("session_shutdown", {}), (w) => w.emit("session_tree", {})]) {
    const w = world({}, () => new Promise(() => {}));
    await fill(w, SHORT);
    assert.equal(w.requests[0].options.signal.aborted, false);
    await end(w);
    assert.equal(w.requests[0].options.signal.aborted, true);
    assert.equal(w.requests.length, 1);
    assert.deepEqual(w.customs("compaction-cap"), []);
  }
});

test("a cancel of the compaction ends the summary that it waits for", async () => {
  const w = world({}, async (_, request) => (stretchOf(request) === "E" ? new Promise(() => {}) : answer(_, request)));
  await fill(w);
  const cancel = new AbortController();
  const pending = w.compact({ signal: cancel.signal });
  await settle();
  cancel.abort();
  assert.deepEqual(await pending, { cancel: true });
  assert.ok(w.requests.at(-1).options.signal.aborted);
});

test("nothing goes out ahead where pi does not compact by itself, or where eidnara folds", async () => {
  const off = world({}, answer, { enabled: false });
  await fill(off);
  const folded = world({}, answer);
  folded.asks["eidnara:folds"] = (ask) => { ask.yes = true; };
  await fill(folded);
  assert.deepEqual([off.requests.length, folded.requests.length], [0, 0]);
});

test("a request for notes begins with the whole payload of the agent in pi's Bedrock adapter", async () => {
  const messages = [PROMPT, user("do it"), { ...assistant("", ["c"]), content: [{ type: "text", text: "I look." }, { type: "toolCall", id: "c", name: "bash", arguments: { command: "ls" } }] }, { ...result("a.txt", "c"), content: [{ type: "text", text: "a.txt" }, { type: "image", data: "AAAA", mimeType: "image/png" }] }];
  const more = { reasoning: "medium", sessionId: "s" };
  const agent = await bedrockPayload({ messages }, more);
  const notes = async (given = messages, options = more) => bedrockPayload({ messages: [...given, assistant("done"), user("take notes")] }, options);
  assert.deepEqual(agent.messages.at(-1).content.at(-1), { cachePoint: { type: "default" } });
  const payload = await notes();
  assert.equal(extendsPayload(payload, agent), true);
  assert.deepEqual(payload.messages.at(-1).content.at(-1), { cachePoint: { type: "default" } });
  // The agent went on meanwhile.
  assert.equal(extendsPayload(payload, await bedrockPayload({ messages: [...messages, assistant("done"), user("next"), assistant("more")] }, more)), true);
  assert.equal(extendsPayload(await notes(messages, { ...more, reasoning: "high" }), agent), false);
  assert.equal(extendsPayload(await notes([{ ...PROMPT, content: "OTHER" }, ...messages.slice(1)]), agent), false);
  assert.equal(extendsPayload(await notes([{ ...PROMPT, toolsAdded: [] }, ...messages.slice(1)]), agent), false);
  assert.equal(extendsPayload(await notes([PROMPT, user("do that"), ...messages.slice(2)]), agent), false);
  for (const odd of [undefined, null, 5, {}, { messages: [] }]) assert.equal(extendsPayload(payload, odd), false);
});
