import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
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
  const state = { tokens: 0, prompt: PROMPT.content, sent: (payload) => payload };
  const ctx = {
    model, cwd: dir, sessionManager: manager, getContextUsage: () => ({ tokens: state.tokens, contextWindow: window }), isProjectTrusted: () => true, getSystemPrompt: () => state.prompt,
    ui: { notify: (text) => notes.push(text), setStatus: () => {} },
    modelRegistry: { find: () => undefined, getAvailable: () => [], streamSimple: async (requested, context, options) => {
      const messages = context.messages[0].role === "system" ? context.messages : [{ role: "system", content: "" }, ...context.messages];
      try { await options.onPayload?.(payloadOf({ messages }), requested); } catch (error) { return { result: async () => ({ role: "assistant", content: [], stopReason: "error", errorMessage: error.message, usage: usage(0) }) }; }
      return stream(requested, context, options);
    } },
  };
  const emit = async (name, event) => { let out; for (const handler of handlers[name] ?? []) out = (await handler({ type: name, ...event }, ctx)) ?? out; return out; };
  /** One turn of the agent: a request with all that stands so far, then what the turn adds. */
  const turn = async (messages, tokens, more = {}) => {
    const entries = () => buildSessionProjection(manager.getBranch());
    await emit("before_provider_request", { payload: state.sent(payloadOf({ messages: convertToLlm(entries().messages) })) });
    for (const message of messages) manager.appendMessage(message);
    state.tokens = tokens;
    const { entries: contextEntries, messages: contextMessages } = entries();
    const out = await emit("turn_end", { outcome: "completed", entries: [], continue: false, message: messages.at(-1), toolResults: [], context: { contextEntries, contextMessages, llmMessages: convertToLlm(contextMessages), pendingMessages: [], canContinue: true }, ...more });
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
  assert.deepEqual(Object.keys(world({ ahead: false }, answer).handlers), ["session_before_compact"]);
});

test("each complete stretch gets its notes once, from half of the threshold on, behind the agent's own conversation", async () => {
  const w = world({}, answer);
  await w.turn(round("A"), 60_000);
  await w.turn(round("B"), 100_000);
  await w.turn(round("C"), 170_000);
  assert.equal(w.requests.length, 0, "the threshold is 360,000 tokens, and this is below its half");
  await w.turn(round("D"), 190_000);
  assert.deepEqual(w.requests.map(stretchOf), ["A"], "the stretch of C and D can still grow");
  await w.turn(round("E"), 230_000);
  await w.turn(round("F"), 270_000);
  assert.deepEqual(w.requests.map(stretchOf), ["A", "C"]);
  for (const request of w.requests) {
    assert.ok(isLive(request));
    assert.deepEqual(request.context.messages[0].toolsAdded, TOOLS);
    assert.deepEqual([request.options.reasoning, request.options.sessionId, request.options.cacheRetention, request.options.disableContinuation], ["medium", w.manager.getSessionId(), undefined, true]);
    assert.equal(request.context.messages.at(-1).role, "user");
    assert.ok(said(request.context.messages.slice(-1), "user").includes("Keep the rules of the work complete."));
  }
  assert.ok(w.requests[0].prompt.includes(`answer B\n</last-words>`));
  const kept = w.customs("deep-compact-note");
  assert.deepEqual(kept.map(({ at, count, text }) => [at, count, text]), [[0, 8, NOTE("A")], [8, 8, NOTE("C")]]);
  assert.deepEqual(w.paid.map(({ kind, provider, model }) => [kind, provider, model]), [["deep-compact", "p", "m"], ["deep-compact", "p", "m"]]);
  assert.deepEqual(w.customs("compaction-cap"), []);
});

test("close to the threshold the summary is written beside the agent, and the end of a turn puts it in place", async () => {
  const w = world({}, answer);
  const labels = ["A", "B", "C", "D", "E", "F", "G"];
  for (const [i, label] of labels.entries()) assert.equal(await w.turn(round(label), 60_000 + 40_000 * i), undefined);
  assert.deepEqual(w.requests.map(stretchOf), ["A", "C", "E"]);
  assert.equal(w.requests.length, 3, "each stretch goes out once, the last one with the summary");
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
  // pi appends the draft, and the next cycle begins with what stands behind it.
  w.manager.appendCompaction(draft.summary, draft.firstKeptEntryId, 330_000, draft.details, true, draft.usage);
  assert.equal(await w.turn(round("I"), 100_000), undefined);
  await w.turn(round("J"), 200_000);
  await w.turn(round("K"), 240_000);
  assert.ok(w.requests.slice(3).every((request) => stretchOf(request) !== "A"));
  assert.ok(w.requests.length > 3);
});

test("a compaction that comes first waits for the summary on its way, and a compaction by hand takes the notes", async () => {
  for (const reason of ["threshold", "overflow", "manual"]) {
    let open;
    const gate = new Promise((done) => { open = done; });
    const w = world({}, async (_, request) => { if (stretchOf(request) === "E") await gate; return NOTE(stretchOf(request)); });
    for (const [i, label] of ["A", "B", "C", "D", "E", "F", "G"].entries()) await w.turn(round(label), 60_000 + 40_000 * i);
    assert.deepEqual(w.requests.map(stretchOf), ["A", "C", "E"]);
    const pending = w.compact({ reason });
    await settle();
    assert.equal(w.requests.length, reason === "manual" ? 4 : 3);
    open();
    const { compaction } = await pending;
    assert.deepEqual(compaction.details.parts, [NOTE("A"), NOTE("C"), NOTE("E")]);
    assert.equal(w.requests.length, reason === "manual" ? 4 : 3, reason);
    // By hand the span is pi's own, and the last stretch goes out by itself.
    if (reason === "manual") assert.ok(!isLive(w.requests[3]) && w.requests[2].options.signal.aborted);
  }
});

test("a compaction takes a note that is still being written, and asks for the text once", async () => {
  let open;
  const gate = new Promise((done) => { open = done; });
  const w = world({}, async (_, request) => { if (stretchOf(request) === "A") await gate; return NOTE(stretchOf(request)); });
  for (const [i, label] of ["A", "B", "C", "D"].entries()) await w.turn(round(label), 70_000 + 40_000 * i);
  assert.deepEqual(w.requests.map(stretchOf), ["A"]);
  const pending = w.compact({ reason: "manual" });
  await settle();
  open();
  assert.deepEqual((await pending).compaction.details.parts, [NOTE("A"), NOTE("C")]);
  assert.deepEqual(w.requests.map(stretchOf), ["A", "C"]);
});

test("a summary that is ready does not stand for a conversation that changed, or for a long one behind its cut", async () => {
  const until = async () => {
    const w = world({}, answer);
    for (const [i, label] of ["A", "B", "C", "D", "E", "F", "G"].entries()) await w.turn(round(label), 60_000 + 40_000 * i);
    return w;
  };
  const edited = await until();
  edited.manager.appendContextEdit(edited.manager.getBranch()[1].id, { content: "A was replaced" });
  assert.equal(await edited.turn(round("H"), 320_000), undefined);
  assert.equal(edited.paid.at(-1).kind, "deep-compact");
  const grown = await until();
  assert.equal(await grown.turn([user("z".repeat(600_000)), assistant("done")], 340_000), undefined);
  const other = await until();
  assert.equal(await other.turn(round("H"), 320_000, { entries: [{ type: "compaction", summary: "of another extension", firstKeptEntryId: null }] }), undefined);
});

test("where the cache does not hold the conversation, a stretch goes out by itself", async () => {
  const plain = async (change) => {
    const w = world({}, answer);
    change(w);
    for (const [i, label] of ["A", "B", "C", "D"].entries()) await w.turn(round(label), 70_000 + 40_000 * i);
    assert.deepEqual(w.requests.map(stretchOf), ["A"]);
    assert.equal(w.customs("deep-compact-note").length, 1);
    return isLive(w.requests[0]);
  };
  assert.equal(await plain(() => {}), true);
  // Another extension changes each payload of the agent on its way out.
  assert.equal(await plain((w) => { w.state.sent = (payload) => ({ ...payload, tools: [] }); }), false);
  assert.equal(await plain((w) => { w.state.sent = (payload) => ({ ...payload, messages: payload.messages.map((m) => ({ ...m, extra: 1 })) }); }), false);
  // A prompt that replaces the one of the session for a run is part of the conversation that was sent.
  const forced = world({}, answer);
  forced.state.prompt = "ANOTHER PROMPT";
  forced.state.sent = (payload) => ({ ...payload, system: "ANOTHER PROMPT" });
  for (const [i, label] of ["A", "B", "C", "D"].entries()) await forced.turn(round(label), 70_000 + 40_000 * i);
  assert.equal(forced.requests.length, 1);
  assert.equal(forced.requests[0].context.messages[0].content, "ANOTHER PROMPT");
});

test("an answer that goes on with the work is no note, and it is no stop either", async () => {
  for (const turn of ["Continuing with the next file now.", { stopReason: "toolUse", content: [{ type: "toolCall", id: "t", name: "bash", arguments: {} }] }]) {
    const w = world({}, (_, request) => (isLive(request) ? turn : answer(_, request)));
    for (const [i, label] of ["A", "B", "C", "D"].entries()) await w.turn(round(label), 70_000 + 40_000 * i);
    assert.deepEqual(w.requests.map(isLive), [true, false]);
    assert.deepEqual(w.customs("deep-compact-note").map(({ text }) => text), [NOTE("A")]);
    assert.deepEqual(w.customs("compaction-cap"), []);
  }
});

test("a stop beside the agent leaves its mark, and nothing of the session goes out behind it", async () => {
  const stop = { stopReason: "error", errorMessage: "Provider stopped with: content_filtered", rawStopReason: "content_filtered" };
  for (const end of [stop, { ...stop, errorMessage: "Provider stopped with: refusal", rawStopReason: "refusal" }, "I'm sorry, I can't help with that."]) {
    const w = world({}, () => end);
    for (const [i, label] of ["A", "B", "C", "D", "E", "F", "G", "H"].entries()) await w.turn(round(label), 70_000 + 40_000 * i);
    assert.equal(w.requests.length, 1);
    assert.deepEqual(w.customs("compaction-cap").map(({ stop: stopped, tokens }) => [stopped, tokens]), [[true, 190_000]]);
    const { compaction } = await w.compact();
    assert.throws(() => compaction.summary, /is not sent again/);
    assert.equal(w.requests.length, 1);
  }
});

test("a fault beside the agent is tried again behind a later turn, twice at most, and holds no compaction back", async () => {
  const w = world({}, (_, request) => (stretchOf(request) === "A" ? { stopReason: "error", errorMessage: "ValidationException: bad request" } : answer(_, request)));
  for (const [i, label] of ["A", "B", "C", "D"].entries()) await w.turn(round(label), 70_000 + 40_000 * i);
  // One request behind the conversation, and then the stretch by itself.
  assert.deepEqual(w.requests.map(isLive), [true, false]);
  for (let i = 0; i < 4; i++) await w.turn([user("go on"), assistant("ok")], 200_000 + i);
  assert.equal(w.requests.length, 4);
  assert.deepEqual(w.customs("compaction-cap"), []);
});

test("an abort of the agent ends the work beside it", async () => {
  for (const end of [(w) => w.turn([assistant("half")], 200_000, { outcome: "aborted" }), (w) => w.emit("agent_settled", { aborted: true }), (w) => w.emit("session_shutdown", {}), (w) => w.emit("session_tree", {})]) {
    const w = world({}, () => new Promise(() => {}));
    for (const [i, label] of ["A", "B", "C", "D"].entries()) await w.turn(round(label), 70_000 + 40_000 * i);
    assert.equal(w.requests[0].options.signal.aborted, false);
    await end(w);
    assert.equal(w.requests[0].options.signal.aborted, true);
    assert.equal(w.requests.length, 1);
    assert.deepEqual([w.customs("compaction-cap"), w.customs("deep-compact-note")], [[], []]);
  }
});

test("a cancel of the compaction ends the summary that it waits for", async () => {
  const w = world({}, async (_, request) => (stretchOf(request) === "E" ? new Promise(() => {}) : answer(_, request)));
  for (const [i, label] of ["A", "B", "C", "D", "E", "F", "G"].entries()) await w.turn(round(label), 60_000 + 40_000 * i);
  const cancel = new AbortController();
  const pending = w.compact({ signal: cancel.signal });
  await settle();
  cancel.abort();
  assert.deepEqual(await pending, { cancel: true });
  assert.ok(w.requests.at(-1).options.signal.aborted);
});

test("nothing goes out ahead where pi does not compact by itself, or where eidnara folds", async () => {
  const run = async (w) => { for (const [i, label] of ["A", "B", "C", "D", "E", "F", "G"].entries()) await w.turn(round(label), 60_000 + 40_000 * i); return w.requests.length; };
  assert.equal(await run(world({}, answer, { enabled: false })), 0);
  const folded = world({}, answer);
  folded.asks["eidnara:folds"] = (ask) => { ask.yes = true; };
  assert.equal(await run(folded), 0);
});

test("the ledger and the versions for later come with the notes that are written ahead", async () => {
  const w = world({ ledger: true, aging: true }, (_, request) => `## Ledger\n- add rule [rule-${stretchOf(request)}]: Keep to rule ${stretchOf(request)} always.\n\n${NOTE(stretchOf(request))}\n\n<shorter>\n- short\n</shorter>\n<shortest>\n- s\n</shortest>`);
  for (const [i, label] of ["A", "B", "C", "D", "E", "F", "G"].entries()) await w.turn(round(label), 60_000 + 40_000 * i);
  const { entries: [draft] } = await w.turn(round("H"), 330_000);
  assert.deepEqual(draft.details.ledger.map(({ text }) => text), ["A", "C", "E"].map((label) => `Keep to rule ${label} always.`));
  assert.deepEqual(draft.details.notes.map(({ id, levels }) => [id, levels.length]), [["1.1", 3], ["1.2", 3], ["1.3", 3]]);
  assert.equal(w.requests.length, 3);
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
