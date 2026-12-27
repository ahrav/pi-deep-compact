import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import deepCompact, { readEarlier } from "../extensions/deep-compact/index.ts";
import { files, MODEL, preparation, scriptedStream, user } from "./support.mjs";

let agentDir;
beforeEach(() => { agentDir = mkdtempSync(join(tmpdir(), "deep-compact-")); process.env.PI_CODING_AGENT_DIR = agentDir; });

function setup(answers, { model = MODEL, models = {}, window } = {}) {
  const handlers = {};
  deepCompact({ on: (name, handler) => { handlers[name] = handler; } });
  const { stream, requests } = scriptedStream(answers);
  const notes = [], status = [];
  const ctx = { model, getContextUsage: () => (window === undefined ? undefined : { tokens: null, contextWindow: window, percent: null }), ui: { notify: (text, type) => notes.push([type, text]), setStatus: (key, text) => status.push(text) }, modelRegistry: { find: (provider, id) => models[`${provider}/${id}`], streamSimple: stream } };
  return { handlers, ctx, requests, notes, status, run: (event = {}) => handlers.session_before_compact({ preparation: preparation([user("a")]), branchEntries: [], signal: new AbortController().signal, reason: "manual", willRetry: false, ...event }, ctx) };
}

test("it registers the compaction hook and nothing else", () => {
  assert.deepEqual(Object.keys(setup([]).handlers), ["session_before_compact"]);
});

test("a compaction returns the summary and clears the status", async () => {
  const s = setup(["SUMMARY"]);
  const { compaction } = await s.run();
  assert.equal(compaction.summary, "SUMMARY");
  assert.equal(compaction.firstKeptEntryId, "kept");
  assert.deepEqual(s.status, ["summarized 0 of 1 parts", "summarized 1 of 1 parts", undefined]);
  assert.deepEqual(s.notes, []);
});

test("text typed after /compact reaches the request behind the rules", async () => {
  const s = setup(["SUMMARY"]);
  await s.run({ customInstructions: "keep the port numbers" });
  assert.ok(s.requests[0].prompt.indexOf("Keep the rules of the work complete.") < s.requests[0].prompt.indexOf("keep the port numbers"));
});

test("a failure warns, clears the status, and leaves the summary to pi", async () => {
  const s = setup([{ stopReason: "length" }]);
  assert.equal(await s.run(), undefined);
  assert.match(s.notes[0][1], /Pi writes this summary instead/);
  assert.equal(s.status.at(-1), undefined);
});

test("a cancelled compaction is cancelled in pi too, warns of nothing, and leaves no status", async () => {
  const controller = new AbortController();
  const s = setup(() => { controller.abort(); return { stopReason: "aborted", content: [{ type: "text", text: "PARTIAL" }] }; });
  assert.deepEqual(await s.run({ signal: controller.signal }), { cancel: true });
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(s.notes, []);
  assert.equal(s.status.at(-1), undefined);
});

test("the window pi reports for the session bounds the parts, also with another summarizer", async () => {
  const strong = { ...MODEL, provider: "q", id: "strong" };
  writeFileSync(join(agentDir, "deep-compact.json"), '{"model":"q/strong"}');
  const details = { parts: ["a".repeat(3_000), "b".repeat(3_000)] };
  for (const [window, count] of [[10_000, 2], [100_000, 3]]) {
    const s = setup(() => "s", { models: { "q/strong": strong }, window });
    const { compaction: out } = await s.run({ branchEntries: [compaction(details)] });
    assert.equal(out.details.parts.length, count);
  }
});

test("a virtual model that states no window uses one request for a short span", async () => {
  const s = setup(() => "s", { model: { ...MODEL, contextWindow: 0 } });
  const out = await s.run({ preparation: preparation(Array.from({ length: 40 }, () => user("a"))), branchEntries: [compaction({ parts: ["one", "two"] })] });
  assert.equal(s.requests.length, 1);
  assert.deepEqual(out.compaction.details.parts, ["one", "two", "s"]);
});

test("a session with no model is left to pi", async () => {
  const s = setup([], { model: null });
  assert.equal(await s.run(), undefined);
  assert.equal(s.requests.length, 0);
});

test("the configured model and effort write the summary", async () => {
  writeFileSync(join(agentDir, "deep-compact.json"), '{"model":"q/strong","effort":"xhigh"}');
  const strong = { ...MODEL, provider: "q", id: "strong" };
  const s = setup(["S"], { models: { "q/strong": strong } });
  await s.run();
  assert.equal(s.requests[0].model, strong);
  assert.equal(s.requests[0].options.reasoning, "xhigh");
});

test("an unknown model or a broken file warns and the session's model writes the summary", async () => {
  for (const text of ['{"model":"q/none"}', "{"]) {
    writeFileSync(join(agentDir, "deep-compact.json"), text);
    const s = setup(["S"]);
    assert.equal((await s.run()).compaction.summary, "S");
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

test("stored parts come back as they were stored", () => {
  const out = readEarlier({ preparation: preparation([], { previousSummary: "joined" }), branchEntries: [compaction({ parts: ["one", "two"], readFiles: [], modifiedFiles: [] })] });
  assert.deepEqual(out.earlier, ["one", "two"]);
});

test("a first compaction has no earlier parts", () => {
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
  for (const details of [{ readFiles: "a" }, { readFiles: [1, null, "ok"] }, { parts: { 0: "x" } }, [], 5]) {
    const out = readEarlier({ preparation: preparation([], { previousSummary: "text" }), branchEntries: [compaction(details)] });
    assert.ok([...out.preparation.fileOps.read].every((f) => f === "ok"));
    assert.deepEqual(out.earlier, ["text"]);
  }
});

test("the parts of one compaction stand unchanged in the next", async () => {
  const first = setup(["FIRST"]);
  const one = (await first.run()).compaction;
  const second = setup(["SECOND"]);
  const two = (await second.run({ preparation: preparation([user("b")], { previousSummary: one.summary }), branchEntries: [compaction(one.details, { fromHook: true, summary: one.summary })] })).compaction;
  assert.deepEqual(two.details.parts, ["FIRST", "SECOND"]);
  assert.ok(!second.requests[0].prompt.includes("FIRST"));
});
