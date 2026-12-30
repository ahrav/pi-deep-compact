import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { files, MODEL, preparation, scriptedStream, user } from "./support.mjs";
import deepCompact, { readEarlier } from "../extensions/deep-compact/index.ts";
import { joinParts } from "../extensions/deep-compact/fold.ts";

const SUMMARY = "## Goal\n- one";
/** Lets a stopped request go out again, as deep-compact.json can say. */
const resend = () => writeFileSync(join(agentDir, "deep-compact.json"), '{"resendStopped":true}');

let agentDir;
beforeEach(() => { agentDir = mkdtempSync(join(tmpdir(), "deep-compact-")); process.env.PI_CODING_AGENT_DIR = agentDir; process.env.HOME = agentDir; delete process.env.PI_STOPS_STAY; delete process.env.FILTER_RECOVERY_ORDER; });

function setup(answers, { model = MODEL, models = {}, cwd = agentDir } = {}) {
  const handlers = {}, asks = {}, entries = [];
  deepCompact({ on: (name, handler) => { handlers[name] = handler; }, events: { on: (name, handler) => { asks[name] = handler; }, emit: (name, ask) => { asks[name]?.(ask); } }, appendEntry: (type, data) => entries.push({ type: "custom", customType: type, data }) });
  const { stream, requests } = scriptedStream(answers);
  const notes = [], status = [];
  const ctx = { model, cwd, sessionManager: { getSessionFile: () => "/s/session.jsonl", getEntries: () => entries, getCwd: () => cwd, getHeader: () => ({ cwd }), getBranch: () => entries }, isIdle: () => true, ui: { notify: (text, type) => notes.push([type, text]), setStatus: (_key, text) => status.push(text) }, modelRegistry: { find: (provider, id) => models[`${provider}/${id}`], getAvailable: () => Object.values(models), streamSimple: stream } };
  return { handlers, asks, entries, ctx, requests, notes, status, run: (event = {}) => handlers.session_before_compact({ preparation: preparation([user("a")]), branchEntries: [], signal: new AbortController().signal, reason: "manual", willRetry: false, ...event }, ctx) };
}

test("it registers the compaction hook, the two that tell of its end, and beside them only what the work ahead needs", () => {
  assert.deepEqual(Object.keys(setup([]).handlers), ["provider_stream_event", "session_compact", "session_compact_failed", "session_before_compact"]);
  writeFileSync(join(agentDir, "deep-compact.json"), '{"ahead":true}');
  assert.deepEqual(Object.keys(setup([]).handlers).sort(), ["agent_settled", "before_provider_request", "provider_stream_event", "session_before_compact", "session_compact", "session_compact_failed", "session_shutdown", "session_tree", "turn_end"]);
});

test("a refusal in the agent's stream leaves one mark in the session, in each form that OpenAI gives it", () => {
  const part = { type: "refusal", refusal: "no" };
  for (const refusal of [
    { type: "response.refusal.delta", delta: "no" }, { type: "response.content_part.added", part }, { type: "response.output_item.done", item: { content: [part] } },
    { type: "response.completed", response: { output: [{ type: "reasoning" }, { type: "message", content: [{ type: "output_text", text: "well" }, part] }] } },
    { choices: [{ delta: { refusal: "no" } }] },
  ]) {
    const s = setup([]);
    s.ctx.sessionManager.getLeafEntry = () => s.entries.at(-1);
    const says = (data) => s.handlers.provider_stream_event({ data }, s.ctx);
    for (const other of [undefined, {}, { type: "response.output_text.delta", delta: "I refuse" }, { type: "response.completed", response: { output: [{ content: [{ type: "output_text", text: "done" }] }] } }, { choices: [{ delta: { content: "no", refusal: null } }] }]) says(other);
    assert.deepEqual(s.entries, []);
    // The entry of another extension is no mark.
    s.entries.push({ type: "custom", customType: "another" });
    says(refusal);
    says(refusal);
    assert.deepEqual(s.entries.map(({ customType }) => customType), ["another", "deep-compact-refused"]);
  }
});

test("a compaction returns the summary and clears the status", async () => {
  const s = setup([SUMMARY]);
  const { compaction } = await s.run();
  assert.equal(compaction.summary, SUMMARY);
  assert.equal(compaction.firstKeptEntryId, "kept");
  assert.deepEqual(s.status, ["noted 0 of 1 stretches", "noted 1 of 1 stretches", undefined]);
  assert.deepEqual(s.notes, []);
});

test("text typed after /compact reaches the request behind the rules", async () => {
  const s = setup([SUMMARY]);
  await s.run({ customInstructions: "keep the port numbers" });
  assert.ok(s.requests[0].prompt.indexOf("Keep the rules of the work complete.") < s.requests[0].prompt.indexOf("keep the port numbers"));
});

test("a cancelled compaction is cancelled in pi too, warns of nothing, and leaves no status", async () => {
  const controller = new AbortController();
  const s = setup(() => { controller.abort(); return { stopReason: "aborted", content: [{ type: "text", text: "PARTIAL" }] }; });
  assert.deepEqual(await s.run({ signal: controller.signal }), { cancel: true });
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(s.notes, []);
  assert.deepEqual(s.entries, []);
  assert.equal(s.status.at(-1), undefined);
});

test("a status line that throws and a session that cannot be read give pi no summary to write", async () => {
  const s = setup([SUMMARY]);
  let calls = 0;
  s.ctx.ui.setStatus = () => { calls++; throw new Error("the context is stale"); };
  assert.equal((await s.run()).compaction.summary, SUMMARY);
  assert.ok(calls > 0);
  const gone = setup([SUMMARY]);
  gone.ctx.sessionManager.getEntries = () => { throw new Error("the context is stale"); };
  process.env.PI_STOPS_STAY = "1";
  const out = await gone.run();
  assert.throws(() => out.compaction.summary, /stale/);
  assert.equal(gone.requests.length, 0);
});

test("a session with no model is left to pi", async () => {
  const s = setup([], { model: null });
  assert.equal(await s.run(), undefined);
  assert.equal(s.requests.length, 0);
});

test("the configured model and effort write the summary", async () => {
  writeFileSync(join(agentDir, "deep-compact.json"), '{"model":"q/strong","effort":"xhigh"}');
  const strong = { ...MODEL, provider: "q", id: "strong" };
  const s = setup([SUMMARY], { models: { "q/strong": strong } });
  await s.run();
  assert.equal(s.requests[0].model, strong);
  assert.equal(s.requests[0].options.reasoning, "xhigh");
});

test("an unknown model or a broken file warns and the session's model writes the summary", async () => {
  for (const text of ['{"model":"q/none"}', "{"]) {
    writeFileSync(join(agentDir, "deep-compact.json"), text);
    const s = setup([SUMMARY]);
    assert.equal((await s.run()).compaction.summary, SUMMARY);
    assert.equal(s.requests[0].model, MODEL);
    assert.equal(s.notes[0][0], "warning");
    assert.match(s.notes[0][1], text === "{" ? /deep-compact\.json is not usable/ : /q\/none is not available/);
  }
});

const compaction = (details, more = {}) => ({ type: "compaction", id: "c", parentId: null, timestamp: "", summary: "", firstKeptEntryId: "k", tokensBefore: 1, details, ...more });
const lists = "\n\n<read-files>\n/a.md\n</read-files>\n\n<modified-files>\n/b.ts\n</modified-files>";

test("file lists of the last compaction move from its text to the new lists", () => {
  const input = preparation([], { previousSummary: `## Goal\nx${lists}`, fileOps: files(["/c.md"], ["/d.ts"]) });
  const copy = structuredClone(input);
  const out = readEarlier({ preparation: input, branchEntries: [compaction({ readFiles: ["/old.md"] }), compaction({ readFiles: ["/a.md"], modifiedFiles: ["/b.ts"] }, { fromHook: true }), { type: "message" }] });
  assert.deepEqual(out.earlier, ["## Goal\nx"]);
  assert.deepEqual([...out.preparation.fileOps.read], ["/c.md", "/a.md"]);
  assert.deepEqual([...out.preparation.fileOps.edited], ["/d.ts", "/b.ts"]);
  assert.deepEqual(input, copy);
});

test("a first compaction has no earlier text", () => {
  assert.deepEqual(readEarlier({ preparation: preparation([]), branchEntries: [] }).earlier, []);
  assert.deepEqual(readEarlier({ preparation: preparation([], { previousSummary: " " }), branchEntries: [] }).earlier, []);
  assert.deepEqual(readEarlier({ preparation: preparation([], { previousSummary: "x" }), branchEntries: [] }).earlier, ["x"]);
});

test("a summary whose lists have no details keeps them in its text", () => {
  assert.deepEqual(readEarlier({ preparation: preparation([], { previousSummary: `x${lists}` }), branchEntries: [compaction(undefined)] }).earlier, [`x${lists}`]);
});

test("details that hold no lists leave them in the text", () => {
  assert.deepEqual(readEarlier({ preparation: preparation([], { previousSummary: `x${lists}` }), branchEntries: [compaction({ model: "other" })] }).earlier, [`x${lists}`]);
});

test("details of another shape are ignored", () => {
  for (const details of [{ readFiles: "a" }, { readFiles: [1, null, "ok"] }, { parts: { 0: "x" } }, { parts: ["", 4] }, [], 5]) {
    const out = readEarlier({ preparation: preparation([], { previousSummary: "text" }), branchEntries: [compaction(details)] });
    assert.ok([...out.preparation.fileOps.read].every((f) => f === "ok"));
    assert.deepEqual(out.earlier, ["text"]);
  }
});


const fails = (out) => { assert.deepEqual(Object.keys(out), ["compaction"]); try { return void out.compaction.summary; } catch (error) { return error.message; } };
const stopped = { stopReason: "error", errorMessage: "Provider stopped with: content_filtered", rawStopReason: "content_filtered" };
/** A stop for another reason than the content filter and the cyber policy. */
const refused = { stopReason: "error", errorMessage: "Provider stopped with: refusal", rawStopReason: "refusal" };
const at = (tokens) => ({ preparation: preparation([user("a")], { tokensBefore: tokens }), reason: "threshold" });

test("another writer of summaries learns that this one is loaded", () => {
  const ask = {};
  setup([]).asks["deep-compact:writes"](ask);
  assert.deepEqual(ask, { yes: true });
});

test("where eidnara folds, this one sends nothing, answers nothing and says that it does not write", async () => {
  const s = setup(() => SUMMARY), asked = [];
  let folds = true;
  s.asks["eidnara:folds"] = (ask) => { asked.push(ask); if (folds) ask.yes = true; };
  for (const reason of ["threshold", "manual", "overflow"]) assert.equal(await s.run({ reason }), undefined);
  assert.equal(s.requests.length, 0);
  assert.deepEqual([s.entries, s.status, s.notes], [[], [], []]);
  assert.deepEqual(asked.map((ask) => [ask.reason, ask.ctx === s.ctx]), [["threshold", true], ["manual", true], ["overflow", true]]);
  const ask = {};
  s.asks["deep-compact:writes"](ask);
  assert.deepEqual(ask, {});
  // eidnara is loaded, and its folding is off or it leaves this compaction to pi.
  folds = false;
  assert.equal((await s.run()).compaction.summary, SUMMARY);
  s.asks["deep-compact:writes"](ask);
  assert.deepEqual(ask, { yes: true });
});

test("a failure ends the compaction as pi's own, clears the status, and leaves one mark", async () => {
  const s = setup([{ stopReason: "error", errorMessage: "ValidationException: bad request" }]);
  assert.match(fails(await s.run(at(1_000))), /bad request/);
  assert.equal(s.status.at(-1), undefined);
  assert.deepEqual(s.entries, [{ type: "custom", customType: "compaction-cap", data: { stop: false, tokens: 1_000 } }]);
});

test("the next try behind a failure sends no stretch again that has its notes", async () => {
  const big = (label) => user(`${label} ${"x".repeat(150_000)}`);
  const labels = (requests) => requests.map(({ prompt }) => /\[User\]: ([A-Z]+) /.exec(prompt)[1]).sort();
  const bad = { stopReason: "error", errorMessage: "ValidationException: bad request" };
  const span = ["ONE", "TWO", "THREE", "FOUR", "FIVE", "SIX", "SEVEN", "EIGHT"].map(big);
  const answer = (fails) => async (_, prompt) => {
    const [label] = labels([{ prompt }]);
    if (fails !== label) return `## Goal\n- ${label}`;
    await new Promise((done) => setTimeout(done, 20));
    return bad;
  };
  const first = setup(answer("SIX"));
  assert.match(fails(await first.run({ preparation: preparation(span, { tokensBefore: 1_000 }) })), /bad request/);
  assert.deepEqual(first.entries.map(({ data }) => [data.stop, data.tokens, data.notes.length]), [[false, 1_000, 7]]);
  // The session has grown by a tenth, and the second try fails on the new stretch.
  const grown = preparation([...span, big("NINE")], { tokensBefore: 1_200 });
  const second = setup(answer("NINE"));
  assert.match(fails(await second.run({ preparation: grown, branchEntries: first.entries })), /bad request/);
  assert.deepEqual(labels(second.requests), ["NINE", "SIX"]);
  const third = setup(answer());
  const { summary } = (await third.run({ preparation: grown, branchEntries: [...first.entries, ...second.entries] })).compaction;
  assert.deepEqual(labels(third.requests), ["NINE"]);
  assert.deepEqual([...summary.matchAll(/^- ([A-Z]+)$/gm)].map(([, label]) => label), ["ONE", "TWO", "THREE", "FOUR", "FIVE", "SIX", "SEVEN", "EIGHT", "NINE"]);
  // Other words behind /compact ask for other notes, and a compaction in between ends the claim of the old ones.
  const focused = setup(answer());
  await focused.run({ preparation: grown, branchEntries: second.entries, customInstructions: "ports" });
  assert.equal(focused.requests.length, 8);
  const later = setup(answer());
  await later.run({ preparation: grown, branchEntries: [...second.entries, compaction({})] });
  assert.equal(later.requests.length, 8);
  // What a file holds under the name in another shape counts for nothing.
  const odd = setup(answer());
  await odd.run({ preparation: grown, branchEntries: [{ type: "custom", customType: "compaction-cap", data: { stop: false, tokens: 1, notes: [null, 5, { at: -1 }, { at: 0, count: 1, key: "k", text: 7 }, { at: 0, count: 1, key: "k", text: "x" }] } }] });
  assert.equal(odd.requests.length, 8);
});

test("behind a failure the next try of its own comes at a tenth more, and /compact or an overflow tries at once", async () => {
  const mark = [{ type: "custom", customType: "compaction-cap", data: { stop: false, tokens: 1_000 } }];
  const s = setup(() => SUMMARY);
  assert.match(fails(await s.run({ ...at(1_099), branchEntries: mark })), /comes at 1100 tokens/);
  assert.equal(s.requests.length, 0);
  assert.equal((await s.run({ ...at(1_101), branchEntries: mark })).compaction.summary, SUMMARY);
  for (const reason of ["manual", "overflow"]) assert.equal((await s.run({ ...at(1_000), branchEntries: mark, reason })).compaction.summary, SUMMARY);
  assert.equal((await s.run({ ...at(1_000), branchEntries: [...mark, compaction({})] })).compaction.summary, SUMMARY);
});

test("a stopped summary is sent once where stops stay, and no summary of the session follows it", async () => {
  writeFileSync(join(agentDir, "stops-stay-dirs.txt"), agentDir);
  const s = setup([stopped, SUMMARY], { models: { "q/strong": { ...MODEL, provider: "q", id: "strong" } } });
  mkdirSync(join(agentDir, "extensions"));
  writeFileSync(join(agentDir, "extensions/model-ladder.json"), '["strong"]');
  assert.match(fails(await s.run(at(1_000))), /provider stopped the summary/);
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.entries.map((e) => e.data), [{ stop: true, kind: "again", tokens: 1_000 }]);
  // The mark holds on each branch of the session's file, so the branch of the event is empty here.
  for (const reason of ["threshold", "manual", "overflow"]) for (const branchEntries of [s.entries, []]) assert.match(fails(await s.run({ ...at(9_000), branchEntries, reason })), /not sent again/);
  assert.equal(s.requests.length, 1);
});

test("with no setting, text that a filter stopped goes to no provider again", async () => {
  const strong = { ...MODEL, provider: "q", id: "strong" };
  mkdirSync(join(agentDir, "extensions"));
  writeFileSync(join(agentDir, "extensions/model-ladder.json"), '["strong"]');
  const branchEntries = [{ type: "model_change", id: "first", parentId: null }];
  const s = setup([stopped, SUMMARY], { models: { "q/strong": strong } });
  assert.match(fails(await s.run({ ...at(1_000), branchEntries })), /provider stopped the summary/);
  assert.deepEqual(s.requests.map((r) => r.model.id), ["m"]);
  assert.deepEqual(s.entries.map((e) => e.data), [{ stop: true, kind: "again", tokens: 1_000 }]);
  const fork = setup([SUMMARY]);
  for (const reason of ["threshold", "manual", "overflow"]) assert.match(fails(await fork.run({ ...at(9_000), branchEntries, reason })), /not sent again/);
  assert.equal(fork.requests.length, 0);
  // A broken file is no choice of anyone. The choice itself lets the session go on.
  writeFileSync(join(agentDir, "deep-compact.json"), '{"resendStopped":true');
  assert.match(fails(await fork.run({ ...at(9_000), branchEntries })), /not sent again/);
  resend();
  assert.equal((await fork.run({ ...at(9_000), branchEntries })).compaction.summary, SUMMARY);
});

test("elsewhere a stopped summary goes to the next model of the host's order", async () => {
  resend();
  const strong = { ...MODEL, provider: "q", id: "strong" };
  mkdirSync(join(agentDir, "extensions"));
  writeFileSync(join(agentDir, "extensions/model-ladder.json"), '["strong"]');
  const s = setup([stopped, stopped, stopped, stopped, SUMMARY], { models: { "q/strong": strong } });
  assert.equal((await s.run()).compaction.summary, SUMMARY);
  assert.deepEqual(s.requests.map((r) => r.model.id), ["m", "m", "m", "m", "strong"]);
  assert.deepEqual(s.entries, []);
});

test("the settings bound the summary, and the next one keeps it as its first part", async () => {
  writeFileSync(join(agentDir, "deep-compact.json"), '{"maxChars":5000}');
  const first = setup([`## Goal\n${"- a line\n".repeat(5_000)}`]);
  const one = (await first.run()).compaction;
  assert.ok(one.summary.length <= 5_000);
  const second = setup([SUMMARY]);
  const two = (await second.run({ preparation: preparation([user("b")], { previousSummary: one.summary }), branchEntries: [compaction(one.details, { fromHook: true, summary: one.summary })] })).compaction;
  assert.ok(two.summary.length <= 5_000 && two.details.parts.length === 2 && two.summary.includes(SUMMARY));
});

test("the summary takes at most half of what the window has free, whoever writes it", async () => {
  writeFileSync(join(agentDir, "deep-compact.json"), '{"model":"q/wide"}');
  const models = { "q/wide": { ...MODEL, provider: "q", id: "wide", contextWindow: 1_000_000 } };
  // Pi's own settings, and those that compact a window of a million tokens at 600,000. A window of 40,000 has nothing free.
  for (const [contextWindow, reserveTokens, most] of [[40_000, 16_384, 4_000], [64_000, 16_384, 19_520], [128_000, 16_384, 99_520], [0, 16_384, 150_000], [200_000, 16_384, 150_000], [1_000_000, 400_000, 150_000]]) {
    const s = setup([`## Goal\n${"- a line\n".repeat(40_000)}`], { model: { ...MODEL, contextWindow }, models });
    const { summary } = (await s.run({ preparation: preparation([user("a")], { settings: { enabled: true, reserveTokens, keepRecentTokens: 20_000 } }) })).compaction;
    assert.ok(summary.length <= most && summary.length > most * 0.9, `${contextWindow}: ${summary.length}`);
  }
});

test("the parts of the last summary are read one by one", () => {
  const out = readEarlier({ preparation: preparation([], { previousSummary: `${joinParts(["one", "two"])}${lists}` }), branchEntries: [compaction({ parts: ["one", "two"], readFiles: [], modifiedFiles: [] })] });
  assert.deepEqual(out.earlier, ["one", "two"]);
  const odd = `${joinParts(["one", "two"])}\n\n<read-files>\nsrc/a<b.ts\n</read-files>`;
  assert.deepEqual(readEarlier({ preparation: preparation([], { previousSummary: odd }), branchEntries: [compaction({ parts: ["one", "two"], readFiles: ["src/a<b.ts"], modifiedFiles: [] })] }).earlier, ["one", "two"]);
  // Parts of another writer, which its text does not hold, leave the text whole.
  for (const parts of [["intro", "body"], ["one", "two"], ["one", null], ["one", ""], []]) assert.deepEqual(readEarlier({ preparation: preparation([], { previousSummary: "one\n\ntwo" }), branchEntries: [compaction({ parts })] }).earlier, ["one\n\ntwo"]);
});

test("the word that stops stay is asked at each send, and it holds to the end of the compaction", async () => {
  resend();
  const list = join(agentDir, "stops-stay-dirs.txt");
  const s = setup((n) => { if (n === 0) writeFileSync(list, agentDir); return n === 0 ? { stopReason: "error", errorMessage: "terminated" } : stopped; });
  assert.match(fails(await s.run(at(1_000))), /provider stopped/);
  assert.equal(s.requests.length, 2);
  const taken = setup((n) => { writeFileSync(list, n === 0 ? "" : agentDir); return n === 0 ? stopped : SUMMARY; });
  writeFileSync(list, agentDir);
  assert.match(fails(await taken.run(at(1_000))), /provider stopped/);
  assert.equal(taken.requests.length, 1);
});

test("a mark counts from the moment that stops stay, also inside a compaction", async () => {
  resend();
  const list = join(agentDir, "stops-stay-dirs.txt"), fault = { stopReason: "error", errorMessage: "terminated" };
  // The session has a mark from before. A compaction starts, and the word comes behind its first send.
  const s = setup(() => { writeFileSync(list, agentDir); return fault; });
  s.entries.push({ type: "custom", customType: "compaction-cap", data: { stop: true, tokens: 1 } });
  assert.match(fails(await s.run(at(1_000))), /not sent again/);
  assert.equal(s.requests.length, 1);
  // A fork of the session writes its mark while this one waits.
  const fork = setup(() => { writeFileSync(join(agentDir, "deep-compact-stops.txt"), "first\n"); return fault; });
  assert.match(fails(await fork.run({ ...at(1_000), branchEntries: [{ type: "model_change", id: "first", parentId: null }] })), /not sent again/);
  assert.equal(fork.requests.length, 1);
});

test("a list of stopped sessions that does not read for a while bars the send and leaves no mark", async () => {
  process.env.PI_STOPS_STAY = "1";
  const ledger = join(agentDir, "deep-compact-stops.txt"), branchEntries = [{ type: "model_change", id: "first", parentId: null }];
  const s = setup((n) => { if (n > 0) return SUMMARY; mkdirSync(ledger); return { stopReason: "error", errorMessage: "terminated" }; });
  assert.match(fails(await s.run({ ...at(1_000), branchEntries })), /not sent again/);
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.entries, []);
  rmSync(ledger, { recursive: true });
  assert.equal((await s.run({ ...at(1_000), branchEntries })).compaction.summary, SUMMARY);
  symlinkSync(join(agentDir, "none"), ledger);
  assert.match(fails(await s.run({ ...at(1_000), branchEntries })), /not sent again/);
});

test("a second compaction sends nothing while the first one is at work, and ends behind it", async () => {
  for (const [end, first] of [[SUMMARY, ({ compaction }) => assert.equal(compaction.summary, SUMMARY)], [stopped, (out) => assert.match(fails(out), /provider stopped the summary/)]]) {
    let open;
    const s = setup((n) => (n === 0 ? new Promise((done) => { open = () => done(end); }) : SUMMARY));
    const order = [];
    const one = s.run().then((out) => { order.push("first"); return out; });
    const others = [1, 2].map(() => s.run().then((out) => { order.push("other"); return out; }));
    while (!open) await new Promise((next) => setImmediate(next));
    assert.equal(s.requests.length, 1);
    open();
    first(await one);
    for (const other of others) assert.match(fails(await other), /another compaction of this session was at work/);
    assert.deepEqual(order, ["first", "other", "other"]);
    assert.equal(s.requests.length, 1);
  }
});

test("behind the end of a compaction, or its failure, the next one writes again", async () => {
  const s = setup([{ stopReason: "error", errorMessage: "ValidationException: bad request" }, SUMMARY]);
  fails(await s.run());
  assert.equal((await s.run()).compaction.summary, SUMMARY);
  assert.equal(s.requests.length, 2);
});

test("an abort that reaches the second compaction alone ends the first one too", async () => {
  const s = setup(() => new Promise(() => {}));
  const abort = new AbortController();
  const both = [s.run(), s.run({ signal: abort.signal })];
  while (s.requests.length === 0) await new Promise((next) => setImmediate(next));
  abort.abort();
  assert.deepEqual(await Promise.all(both), [{ cancel: true }, { cancel: true }]);
  assert.equal(s.requests.length, 1);
  assert.ok(s.requests[0].options.signal.aborted);
  // One that comes with its abort does the same.
  const late = setup(() => new Promise(() => {}));
  assert.deepEqual(await Promise.all([late.run(), late.run({ signal: AbortSignal.abort() })]), [{ cancel: true }, { cancel: true }]);
});

test("a second compaction waits until pi tells that it has taken the first answer, and one that comes meanwhile waits too", async () => {
  for (const told of ["session_compact", "session_compact_failed", "idle", "replaced"]) {
    const s = setup(() => SUMMARY);
    let idle = () => false, ended = 0;
    s.ctx.isIdle = () => idle();
    const first = s.run(), more = [s.run()];
    // Another extension ended a compaction of its own while the first one here writes.
    s.handlers.session_compact_failed({ reason: "manual", aborted: true });
    s.handlers.session_compact({ reason: "manual" });
    await first;
    more.push(s.run({ reason: "threshold" }));
    for (const one of more) void one.then(() => { ended += 1; });
    await new Promise((next) => setTimeout(next, 30));
    assert.equal(ended, 0, told);
    if (told === "idle") idle = () => true;
    else if (told === "replaced") idle = () => { throw new Error("This extension ctx is stale"); };
    else s.handlers[told]({ reason: "manual" });
    for (const one of more) assert.match(fails(await one), /another compaction of this session was at work/);
    assert.equal(s.requests.length, 1);
    // The next one writes again.
    idle = () => true;
    assert.equal((await s.run()).compaction.summary, SUMMARY);
  }
});

test("the end of one compaction leaves the place of the next one alone", async () => {
  const s = setup((n) => (n === 0 ? SUMMARY : new Promise(() => {})));
  s.ctx.isIdle = () => false;
  await s.run();
  // The first one still looks at pi every few milliseconds when the next one begins.
  s.handlers.session_compact({ reason: "manual" });
  const abort = new AbortController(), next = s.run();
  await new Promise((done) => setTimeout(done, 40));
  const second = s.run({ signal: abort.signal });
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(s.requests.length, 2);
  abort.abort();
  assert.deepEqual(await next, { cancel: true });
  s.handlers.session_compact_failed({ reason: "manual", aborted: true });
  assert.deepEqual(await second, { cancel: true });
});

test("a pi that is never idle again does not hold the second command for good", async () => {
  const s = setup([SUMMARY]);
  s.ctx.isIdle = () => false;
  const { now } = performance;
  const both = [s.run(), s.run()];
  await both[0];
  let skip = 0;
  performance.now = () => now.call(performance) + skip;
  try {
    await new Promise((next) => setTimeout(next, 10));
    skip = 60_000;
    assert.match(fails(await both[1]), /another compaction of this session was at work/);
  } finally {
    performance.now = now;
  }
});

test("a compaction that was prepared ahead of another one's summary, and arrives behind it, sends nothing", async () => {
  const before = [{ type: "compaction", id: "old" }, { type: "message", id: "m", message: { role: "user", content: "a" } }];
  const s = setup([SUMMARY]);
  s.ctx.sessionManager.getBranch = () => [...before, { type: "compaction", id: "new" }];
  assert.match(fails(await s.run({ branchEntries: before })), /compacted meanwhile/);
  assert.deepEqual(await s.run({ branchEntries: before, signal: AbortSignal.abort() }), { cancel: true });
  assert.equal(s.requests.length, 0);
  // A mark or a message that came meanwhile is no summary.
  s.ctx.sessionManager.getBranch = () => [...before, { type: "custom", id: "c" }, { type: "message", id: "n" }];
  assert.equal((await s.run({ branchEntries: before })).compaction.summary, SUMMARY);
});

test("behind a cancel, and behind a throw ahead of the first request, the same extension writes again", async () => {
  const s = setup((n) => (n === 0 ? new Promise(() => {}) : SUMMARY));
  const abort = new AbortController();
  const cancelled = s.run({ signal: abort.signal });
  while (s.requests.length === 0) await new Promise((next) => setImmediate(next));
  abort.abort();
  assert.deepEqual(await cancelled, { cancel: true });
  const { getEntries } = s.ctx.sessionManager;
  s.ctx.sessionManager.getEntries = () => { throw new Error("no entries"); };
  assert.match(fails(await s.run()), /no entries/);
  s.ctx.sessionManager.getEntries = getEntries;
  assert.equal((await s.run()).compaction.summary, SUMMARY);
});

test("a compaction that eidnara answers is left to it beside one that is at work here, and lets no other one in", async () => {
  let open;
  const s = setup(() => new Promise((done) => { open = () => done(SUMMARY); }));
  s.asks["eidnara:folds"] = (ask) => { ask.yes = ask.reason === "threshold"; };
  const first = s.run();
  while (!open) await new Promise((next) => setImmediate(next));
  assert.equal(await s.run({ reason: "threshold" }), undefined);
  const third = s.run();
  await new Promise((next) => setImmediate(next));
  open();
  assert.equal((await first).compaction.summary, SUMMARY);
  assert.match(fails(await third), /another compaction of this session was at work/);
  assert.equal(s.requests.length, 1);
});

test("a cancel in the wait behind a stop leaves the mark once stops stay", async () => {
  resend();
  const controller = new AbortController();
  const s = setup((n) => { if (n === 0) return stopped; setTimeout(() => { writeFileSync(join(agentDir, "stops-stay-dirs.txt"), agentDir); controller.abort(); }, 50); return { stopReason: "error", errorMessage: "terminated" }; });
  assert.deepEqual(await s.run({ ...at(1_000), signal: controller.signal }), { cancel: true });
  assert.equal(s.requests.length, 2);
  assert.deepEqual(s.entries.map((e) => e.data), [{ stop: true, kind: "again", tokens: 1_000 }]);
});

test("a reload during a compaction turns no retry off", async () => {
  resend();
  let gone = false;
  const s = setup((n) => { gone = true; return n === 0 ? stopped : SUMMARY; });
  writeFileSync(join(agentDir, "stops-stay-dirs.txt"), "/none");
  const { cwd, sessionManager } = s.ctx;
  const stale = (value) => ({ get() { if (gone) throw new Error("the context is stale"); return value; } });
  Object.defineProperties(s.ctx, { cwd: stale(cwd), sessionManager: stale({ ...sessionManager }) });
  await s.run(at(1_000));
  assert.equal(s.requests.length, 2);
});

test("a stop beside a cancel is kept where stops stay", async () => {
  process.env.PI_STOPS_STAY = "1";
  const controller = new AbortController();
  const s = setup(() => { controller.abort(); return { ...stopped, stopReason: "aborted" }; });
  assert.deepEqual(await s.run({ ...at(1_000), signal: controller.signal }), { cancel: true });
  assert.deepEqual(s.entries.map((e) => e.data), [{ stop: true, kind: "again", tokens: 1_000 }]);
});

test("a stop by the content filter at each send closes the summaries of the session, where stopped requests go out again", async () => {
  resend();
  const branch = [{ type: "model_change", id: "spent", parentId: null }];
  const s = setup((n) => (n < 4 ? stopped : SUMMARY));
  assert.match(fails(await s.run({ ...at(1_000), branchEntries: branch })), /provider stopped/);
  assert.equal(s.requests.length, 4);
  assert.deepEqual(s.entries.map((e) => e.data), [{ stop: true, kind: "closed", tokens: 1_000 }]);
  for (const reason of ["threshold", "manual"]) assert.match(fails(await s.run({ ...at(9_000), branchEntries: s.entries, reason })), /is not sent again/);
  assert.match(fails(await setup([SUMMARY]).run({ ...at(9_000), branchEntries: branch })), /is not sent again/);
  assert.equal(s.requests.length, 4);
});

const turn = (message) => ({ type: "message", message: { role: "assistant", content: [], stopReason: "stop", ...message } });

test("behind a stopped turn no summary goes out, under each reason of a compaction", async () => {
  resend();
  const refusal = turn({ stopReason: "error", errorMessage: "Provider stopped with: refusal", rawStopReason: "refusal" });
  const filtered = turn({ ...stopped });
  const run = async (branchEntries, reason = "threshold") => {
    const s = setup([SUMMARY]);
    const { compaction } = await s.run({ ...at(1_000), branchEntries, reason });
    if (s.requests.length > 0) return compaction.summary;
    assert.match(fails({ compaction }), /stopped a turn that no answer follows/);
    assert.deepEqual(s.entries, []);
    assert.deepEqual(s.status, []);
    return "none";
  };
  for (const reason of ["threshold", "manual", "overflow"]) assert.equal(await run([refusal], reason), "none");
  assert.equal(await run([turn({}), refusal, turn({ stopReason: "aborted" })]), "none");
  assert.equal(await run([turn({ rawStopReason: "refusal" })]), "none");
  assert.equal(await run([refusal, turn({ content: [{ type: "text", text: "done" }] })]), SUMMARY);
  assert.equal(await run([turn({ content: [{ type: "text", text: "done" }] })]), SUMMARY);
  const answer = turn({ content: [{ type: "text", text: "done" }] });
  const fault = turn({ stopReason: "error", errorMessage: "503 Service Unavailable" });
  const overflows = ["prompt is too long: 210000 tokens > 200000 maximum", "Provider finish_reason: model_context_window_exceeded"].map((errorMessage) => turn({ stopReason: "error", errorMessage }));
  assert.equal(await run([refusal, fault, fault]), "none");
  assert.equal(await run([refusal, filtered]), "none");
  assert.equal(await run([turn({ stopReason: "aborted", rawStopReason: "refusal" })]), "none");
  assert.equal(await run([answer, fault]), SUMMARY);
  // A provider can report success and give no answer. A call of a tool is one.
  for (const content of [[], [{ type: "text", text: " " }, { type: "thinking", thinking: "well" }]]) {
    assert.equal(await run([refusal, turn({ rawStopReason: "completed", content })]), "none");
    assert.equal(await run([answer, turn({ rawStopReason: "completed", content })]), SUMMARY);
  }
  assert.equal(await run([refusal, turn({ stopReason: "toolUse", content: [{ type: "toolCall", id: "t", name: "bash", arguments: {} }] })]), SUMMARY);
  // The text that came ahead of a fault or of an abort is no answer either.
  for (const stopReason of ["error", "aborted"]) assert.equal(await run([refusal, turn({ stopReason, content: [{ type: "text", text: "half of it" }], ...(stopReason === "error" && { errorMessage: "terminated" }) })]), "none");
  // The mark of a refusal in the stream stands ahead of the turn that pi keeps as a good answer, and it counts for that turn alone.
  const mark = { type: "custom", customType: "deep-compact-refused" }, asked = { type: "message", message: { role: "user", content: "go on" } };
  assert.equal(await run([answer, asked, mark, answer]), "none");
  assert.equal(await run([answer, asked, mark]), "none");
  assert.equal(await run([answer, asked, mark, fault, asked, fault]), "none");
  assert.equal(await run([answer, asked, mark, answer, asked, answer]), SUMMARY);
  assert.equal(await run([asked, { ...mark, customType: "another" }, answer]), SUMMARY);
  assert.equal(await run([refusal, turn({ stopReason: "length" })]), "none");
  assert.equal(await run([answer, turn({ stopReason: "length" })]), SUMMARY);
  assert.equal(await run([refusal, turn({ stopReason: "length", content: [{ type: "text", text: "cut" }] })]), SUMMARY);
  assert.equal(await run([refusal, answer, fault]), SUMMARY);
  assert.equal(await run([filtered]), SUMMARY);
  // With no host file, with one whose test reads every error as a stop, and with one that does not load.
  for (const host of [undefined, "export const stopped = (end) => end.stopReason === 'error' || Boolean(end.stopReasons?.length);", "throw new Error('made');"]) {
    if (host) {
      // Node loads one path once in a process, so each file gets a directory of its own.
      process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "deep-compact-"));
      mkdirSync(join(process.env.PI_CODING_AGENT_DIR, "extensions"));
      writeFileSync(join(process.env.PI_CODING_AGENT_DIR, "extensions/model-fallback.ts"), `globalThis.loadedHost = ${JSON.stringify(host)};\n${host}`);
    }
    for (const overflow of overflows) {
      assert.equal(await run([answer, overflow], "overflow"), SUMMARY);
      assert.equal(await run([refusal, overflow], "overflow"), "none");
    }
    assert.equal(globalThis.loadedHost, host);
  }
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.PI_STOPS_STAY = "1";
  assert.equal(await run([filtered]), "none");
  assert.equal(await run([turn({ content: [{ type: "text", text: "done" }] })]), SUMMARY);
  assert.equal(await run([turn({ stopReason: "error", errorMessage: "429 rate limit" })]), SUMMARY);
});

test("behind a stopped turn the word that stops stay ends the sends of a summary at work", async () => {
  resend();
  const s = setup(() => { process.env.PI_STOPS_STAY = "1"; return { stopReason: "error", errorMessage: "terminated" }; });
  assert.match(fails(await s.run({ ...at(1_000), branchEntries: [turn({ ...stopped })] })), /stopped a turn that no answer follows/);
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.entries, []);
});

test("a stop for another reason closes the summaries of the session, its source and its forks, under every setting", async () => {
  resend();
  const branch = [{ type: "model_change", id: "first", parentId: null }];
  const s = setup([refused, SUMMARY]);
  assert.match(fails(await s.run({ ...at(1_000), branchEntries: branch })), /provider stopped the summary/);
  assert.deepEqual(s.entries.map((e) => e.data), [{ stop: true, kind: "closed", tokens: 1_000 }]);
  for (const reason of ["threshold", "manual", "overflow"]) assert.match(fails(await s.run({ ...at(9_000), reason })), /not sent again/);
  const fork = setup([SUMMARY]);
  assert.match(fails(await fork.run({ branchEntries: branch })), /not sent again/);
  assert.equal(s.requests.length + fork.requests.length, 1);
  assert.equal((await setup([SUMMARY]).run({ branchEntries: [{ ...branch[0], id: "other" }] })).compaction.summary, SUMMARY);
  // A mark of an earlier version names no kind, and it holds where stops stay.
  const old = setup([SUMMARY]);
  old.entries.push({ type: "custom", customType: "compaction-cap", data: { stop: true, tokens: 1 } });
  assert.equal((await old.run(at(1_000))).compaction.summary, SUMMARY);
  // A cancel beside such a stop leaves the mark too.
  const controller = new AbortController();
  const cancelled = setup(() => { controller.abort(); return { ...refused, stopReason: "aborted" }; });
  assert.deepEqual(await cancelled.run({ ...at(1_000), signal: controller.signal }), { cancel: true });
  assert.deepEqual(cancelled.entries.map((e) => e.data), [{ stop: true, kind: "closed", tokens: 1_000 }]);
});

test("a summary that may have been stopped bars the same conversation, and one that has grown goes", async () => {
  resend();
  const s = setup(["I can't help with that.", SUMMARY]);
  assert.match(fails(await s.run(at(1_000))), /provider stopped/);
  assert.deepEqual(s.entries.map((e) => e.data), [{ stop: true, kind: "doubt", tokens: 1_000 }]);
  for (const reason of ["threshold", "manual", "overflow"]) assert.match(fails(await s.run({ ...at(1_000), branchEntries: s.entries, reason })), /same conversation is not sent again/);
  // Back in the tree, ahead of the mark, the conversation is the same.
  assert.match(fails(await s.run({ ...at(1_000), branchEntries: [], reason: "manual" })), /same conversation is not sent again/);
  assert.match(fails(await s.run({ ...at(1_050), branchEntries: s.entries })), /comes at 1100 tokens/);
  assert.equal(s.requests.length, 1);
  assert.equal((await s.run({ ...at(1_050), branchEntries: s.entries, reason: "manual" })).compaction.summary, SUMMARY);
});

test("a mark with no data stands in nobody's way", async () => {
  const s = setup([SUMMARY]);
  assert.equal((await s.run({ ...at(1_000), branchEntries: [{ type: "custom", customType: "compaction-cap" }] })).compaction.summary, SUMMARY);
});

test("where stops stay, a stop holds for the source and each fork of a session, and for no other session", async () => {
  resend();
  process.env.PI_STOPS_STAY = "1";
  const branch = (id) => [{ type: "model_change", id, parentId: null }];
  const s = setup([stopped]);
  assert.match(fails(await s.run({ branchEntries: branch("first") })), /provider stopped/);
  // A fork and its source have files of their own and share the first entry.
  const fork = setup([SUMMARY]);
  assert.match(fails(await fork.run({ branchEntries: branch("first") })), /not sent again/);
  assert.equal(fork.requests.length, 0);
  assert.equal((await setup([SUMMARY]).run({ branchEntries: branch("other") })).compaction.summary, SUMMARY);
  delete process.env.PI_STOPS_STAY;
  // A stop from before the rule held counts once it holds.
  assert.match(fails(await setup(() => stopped).run({ branchEntries: branch("early") })), /provider stopped/);
  process.env.PI_STOPS_STAY = "1";
  assert.match(fails(await setup([SUMMARY]).run({ branchEntries: branch("early") })), /not sent again/);
  delete process.env.PI_STOPS_STAY;
  assert.equal((await setup([SUMMARY]).run({ branchEntries: branch("first") })).compaction.summary, SUMMARY);
});
