import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import { addUsage, foldCompaction, historyLimit, joinParts, partsToMerge, SEGMENT_CHARS, segment, segmentLimit, splitFileLists, TOOL_RESULT_CHARS, widenToolResults } from "../extensions/deep-compact/fold.ts";
import { assistant, files, MODEL, preparation, result, scriptedStream, serialize, usage, user } from "./support.mjs";

const resultText = (m) => m.content.map((b) => b.text).join("");
const text = (max) => fc.string({ maxLength: max, unit: fc.constantFrom("a", "b", " ", "\n", "é", "漢", "😀") });
const longText = fc.tuple(fc.integer({ min: 0, max: 45_000 }), fc.integer({ min: 1, max: 97 })).map(([n, k]) => Array.from({ length: n }, (_, i) => String.fromCharCode(97 + ((i * k) % 26))).join(""));
const message = fc.oneof(
  text(80).map(user),
  text(80).map((t) => assistant(t)),
  fc.array(fc.stringMatching(/^[a-z]{1,6}$/), { minLength: 1, maxLength: 3 }).map((ids) => assistant("", ids)),
  fc.oneof(text(80), longText).map((t) => result(t)),
);
const messages = fc.array(message, { maxLength: 25 });


test("widening gives pi's serializer the whole tool result up to the cap, and the cap's worth of a longer one", () => {
  fc.assert(fc.property(longText, (value) => {
    const pieces = widenToolResults([result(value)]);
    const seen = serialize(pieces).split("\n\n[Tool result]: ").join("").replace(/^\[Tool result\]: /, "");
    if (value.length <= TOOL_RESULT_CHARS) assert.equal(seen, value);
    else assert.equal(seen, `${value.slice(0, TOOL_RESULT_CHARS)}\n[... ${value.length - TOOL_RESULT_CHARS} more characters truncated]`);
  }), { numRuns: 200 });
});

test("no cut parts a character that takes two code units", () => {
  for (const [before, after] of [[1_999, 3_000], [19_999, 5_000], [3_999, 0], [1_998, 3_000]]) {
    const value = `${"a".repeat(before)}😀${"b".repeat(after)}`;
    const pieces = widenToolResults([result(value)]).map(resultText);
    assert.ok(pieces.every((piece) => piece.isWellFormed() && piece.length <= 2_000));
    const joined = pieces.join("");
    assert.ok(value.length <= TOOL_RESULT_CHARS ? joined === value : joined.startsWith("a".repeat(before)) && joined.includes("more characters truncated"));
  }
});

test("widening leaves every other message, and the order, as they are", () => {
  fc.assert(fc.property(messages, (input) => {
    const copy = structuredClone(input);
    const output = widenToolResults(input);
    assert.deepEqual(input, copy);
    assert.deepEqual(output.filter((m) => m.role !== "toolResult"), input.filter((m) => m.role !== "toolResult"));
    for (const m of output) if (m.role === "toolResult") assert.ok(resultText(m).length <= 2_000);
    const collapse = (list) => list.map((m) => m.role).filter((role, i, all) => role !== "toolResult" || all[i - 1] !== "toolResult");
    assert.deepEqual(collapse(output), collapse(input));
  }));
});

test("segments hold each message once, in order, and never part a tool result from its call", () => {
  fc.assert(fc.property(messages, fc.integer({ min: 1, max: 6_000 }), (input, limit) => {
    const parts = segment(input, limit);
    assert.deepEqual(parts.flat(), input);
    assert.ok(parts.every((part) => part.length > 0));
    for (const part of parts.slice(1)) assert.notEqual(part[0].role, "toolResult");
  }));
});

test("a segment passes the limit only when it is a single group", () => {
  fc.assert(fc.property(messages, fc.integer({ min: 1, max: 6_000 }), (input, limit) => {
    for (const part of segment(input, limit)) {
      const groups = part.filter((m, i) => i === 0 || m.role !== "toolResult").length;
      const joints = 2 * (groups - 1);
      if (groups > 1) assert.ok(serialize(part).length <= limit + joints, `${serialize(part).length} > ${limit}`);
    }
  }));
});

test("segments are as long as the limit allows", () => {
  fc.assert(fc.property(messages, fc.integer({ min: 1, max: 6_000 }), (input, limit) => {
    const parts = segment(input, limit);
    for (const [i, part] of parts.slice(0, -1).entries()) {
      const next = parts[i + 1];
      const size = next.findIndex((m, k) => k > 0 && m.role !== "toolResult");
      const sum = (list) => { let n = 0, s = 0; while (s < list.length) { let e = s + 1; while (list[e]?.role === "toolResult") e++; n += serialize(list.slice(s, e)).length; s = e; } return n; };
      assert.ok(sum(part) + sum(next.slice(0, size < 0 ? next.length : size)) > limit);
    }
  }));
});

test("sizes at the edge of a cap", () => {
  const at = (n) => widenToolResults([result("q".repeat(n))]).map((m) => resultText(m).length);
  assert.deepEqual(at(2_000), [2_000]);
  assert.deepEqual(at(2_001), [2_000, 1]);
  assert.deepEqual(at(4_000), [2_000, 2_000]);
  assert.deepEqual(at(20_000), Array(10).fill(2_000));
  assert.equal(at(20_001).length, 11);
  const one = [result("q")];
  assert.equal(widenToolResults(one)[0], one[0]);
});

test("an image in a long tool result adds no text", () => {
  const mixed = { ...result("q".repeat(3_000)), content: [{ type: "text", text: "q".repeat(1_500) }, { type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: "r".repeat(1_500) }] };
  assert.equal(widenToolResults([mixed]).map(resultText).join(""), "q".repeat(1_500) + "r".repeat(1_500));
});

test("a group that ends exactly at the limit stays in the segment", () => {
  const size = serialize([user("aaaa")]).length;
  assert.equal(segment([user("aaaa"), user("aaaa")], 2 * size).length, 1);
  assert.equal(segment([user("aaaa"), user("aaaa")], 2 * size - 1).length, 2);
  assert.deepEqual(segment([], 10), []);
});

test("limits follow a small context window", () => {
  assert.equal(segmentLimit(1_000_000), SEGMENT_CHARS);
  assert.equal(segmentLimit(100_000), 120_000);
  assert.equal(historyLimit(200_000), 80_000);
});

const LISTS = "\n\n<read-files>\n/a.md\n</read-files>\n\n<modified-files>\n/b.ts\n</modified-files>";

test("file lists split from the end of a summary and nowhere else", () => {
  fc.assert(fc.property(text(200), fc.constantFrom("", LISTS, "\n\n<read-files>\n/a.md\n</read-files>", "\n\n<modified-files>\n/b.ts\n</modified-files>"), (body, lists) => {
    const trimmed = body.trimEnd();
    assert.deepEqual(splitFileLists(trimmed + lists), { body: trimmed, lists });
  }));
  const inside = `a${LISTS}\n\nb`;
  assert.deepEqual(splitFileLists(inside), { body: inside, lists: "" });
});

test("parts merge only past the limit, and what stays takes at most half of it", () => {
  const sizes = fc.array(fc.integer({ min: 1, max: 50 }), { maxLength: 12 });
  fc.assert(fc.property(sizes, fc.integer({ min: 1, max: 200 }), (list, limit) => {
    const parts = list.map((n) => "p".repeat(n));
    const total = list.reduce((a, b) => a + b, 0);
    const merge = partsToMerge(parts, limit);
    if (total <= limit || parts.length < 2) assert.equal(merge, 0);
    else {
      assert.ok(merge >= 2 && merge <= parts.length);
      const rest = list.slice(merge).reduce((a, b) => a + b, 0);
      assert.ok(rest <= limit / 2);
      if (merge > 2) assert.ok(rest + list[merge - 1] > limit / 2);
    }
  }));
});

test("a merge takes at least two parts, and a part of exactly half the limit stays", () => {
  assert.equal(partsToMerge(["o".repeat(50), "n".repeat(10)], 55), 2);
  assert.equal(partsToMerge(["a".repeat(20), "b".repeat(20), "c".repeat(20)], 40), 2);
});

test("one part stands alone and several are numbered in order", () => {
  assert.equal(joinParts(["only"]), "only");
  const text = joinParts(["old", "new"]);
  assert.match(text, /Where two parts disagree, the later part is current\./);
  assert.match(text, /old\n\n---\n\n# Part 2/);
  assert.ok(text.indexOf("# Part 1 of 2\n\nold") < text.indexOf("# Part 2 of 2\n\nnew"));
});

const options = (stream, { window = 1_000_000, ...more } = {}) => ({ model: MODEL, sessionWindow: window, effort: "high", instructions: "RULES", stream, ...more });
const big = (label) => user(`${label} ${"x".repeat(150_000)}`);
const labelOf = (prompt) => /\[User\]: ([A-Z]+) /.exec(prompt)?.[1];

test("each segment gets one request with its own messages, and the answers stand in order behind the earlier parts", async () => {
  const { stream, requests } = scriptedStream((_, prompt) => `\nabout ${labelOf(prompt)}\n`);
  const progress = [];
  const out = await foldCompaction(
    preparation([big("ONE"), big("TWO")], { turnPrefixMessages: [big("THREE")], isSplitTurn: true, previousSummary: "BEFORE", fileOps: files(["r.md"], ["e.ts"]) }),
    options(stream, { earlier: ["BEFORE"], onProgress: (done, count) => progress.push([done, count]) }),
  );
  assert.deepEqual(requests.map((r) => labelOf(r.prompt)).sort(), ["ONE", "THREE", "TWO"]);
  for (const r of requests) {
    assert.ok(r.prompt.includes("RULES") && !r.prompt.includes("BEFORE") && !r.prompt.includes("<previous-summary>"));
    assert.equal(r.options.reasoning, "high");
    assert.equal(r.prompt.match(/\[User\]: /g).length, 1);
  }
  assert.equal(requests.filter((r) => r.prompt.includes("Create a structured context checkpoint summary")).length, 3);
  const parts = ["BEFORE", "about ONE", "about TWO", "about THREE"];
  assert.equal(out.summary, `${joinParts(parts)}\n\n<read-files>\nr.md\n</read-files>\n\n<modified-files>\ne.ts\n</modified-files>`);
  assert.deepEqual(out.details, { readFiles: ["r.md"], modifiedFiles: ["e.ts"], parts });
  assert.equal(out.firstKeptEntryId, "kept");
  assert.equal(out.tokensBefore, 123);
  assert.equal(out.usage.cost.total, 2 + 4 + 6);
  assert.deepEqual(progress, [[0, 3], [1, 3], [2, 3], [3, 3]]);
});

test("answers keep the order of their segments when they arrive in another order", async () => {
  const delays = { ONE: 30, TWO: 1, THREE: 15 };
  const { stream } = scriptedStream(async (_, prompt) => { await new Promise((done) => setTimeout(done, delays[labelOf(prompt)])); return labelOf(prompt); });
  const out = await foldCompaction(preparation([big("ONE"), big("TWO"), big("THREE")]), options(stream));
  assert.deepEqual(out.details.parts, ["ONE", "TWO", "THREE"]);
});

test("at most eight requests run at once", async () => {
  let running = 0, peak = 0;
  const { stream, requests } = scriptedStream(async () => { peak = Math.max(peak, ++running); await new Promise((done) => setTimeout(done, 5)); running--; return "s"; });
  await foldCompaction(preparation(Array.from({ length: 20 }, () => big("A"))), options(stream));
  assert.equal(requests.length, 20);
  assert.equal(peak, 8);
});

test("every message of the span reaches exactly one request, whole up to the cap", async () => {
  await fc.assert(fc.asyncProperty(messages.filter((m) => m.length > 0), fc.nat(25), async (input, cut) => {
    const { stream, requests } = scriptedStream(() => "s");
    await foldCompaction(preparation(input.slice(0, cut), { turnPrefixMessages: input.slice(cut) }), options(stream, { model: { ...MODEL, contextWindow: 3_000 } }));
    // The scripted model answers in the order of the requests, and the last request can be the merge of old parts.
    const bodies = requests.map((r) => r.prompt.slice("<conversation>\n".length, r.prompt.indexOf("\n</conversation>"))).filter((b) => !b.includes("compacted into the following summary"));
    assert.equal(bodies.filter(Boolean).join("\n\n"), serialize(widenToolResults(input)));
  }), { numRuns: 60 });
});

test("earlier parts stay byte for byte while all parts fit", async () => {
  await fc.assert(fc.asyncProperty(fc.array(text(200).filter((t) => t.trim()), { maxLength: 6 }), async (earlier) => {
    const out = await foldCompaction(preparation([user("a")]), options(scriptedStream(["new"]).stream, { earlier }));
    assert.deepEqual(out.details.parts, [...earlier, "new"]);
  }), { numRuns: 60 });
});

test("past the limit the oldest parts merge into one and the newest stay", async () => {
  const { stream, requests } = scriptedStream(["new", "\nMERGED\n"]);
  const earlier = ["a".repeat(300), "b".repeat(150), "c".repeat(100)];
  const out = await foldCompaction(preparation([user("x")], { fileOps: files(["r"]) }), options(stream, { window: 1_000, earlier }));
  assert.deepEqual(out.details.parts, ["MERGED", "c".repeat(100), "new"]);
  assert.equal(requests.length, 2);
  assert.ok(requests[1].prompt.includes(earlier[0]) && requests[1].prompt.includes(earlier[1]) && !requests[1].prompt.includes(earlier[2]));
  assert.ok(requests[1].prompt.includes("RULES"));
  assert.ok(out.summary.endsWith("<read-files>\nr\n</read-files>"));
  assert.equal(out.summary.match(/<read-files>/g).length, 1);
  assert.equal(out.usage.cost.total, 2 + 4);
});

test("the session's window bounds the parts and the summarizer's window bounds a request", async () => {
  const earlier = ["a".repeat(30_000), "b".repeat(30_000)];
  const wide = scriptedStream(() => "s");
  assert.equal((await foldCompaction(preparation([user("x")]), options(wide.stream, { window: 100_000, earlier }))).details.parts.length, 2);
  const narrow = scriptedStream(() => "s");
  assert.equal((await foldCompaction(preparation([big("ONE")]), options(narrow.stream, { model: { ...MODEL, contextWindow: 100_000 }, earlier }))).details.parts.length, 3);
});

test("a model that states no window gets the segments of a large one", async () => {
  const { stream, requests } = scriptedStream(() => "s");
  await foldCompaction(preparation(Array.from({ length: 50 }, () => user("short"))), options(stream, { model: { ...MODEL, contextWindow: 0 } }));
  assert.equal(requests.length, 1);
});

test("nothing is reported and no partial text is taken after a failure or an abort", async () => {
  for (const user_ of [false, true]) {
    const controller = new AbortController(), progress = [];
    const { stream } = scriptedStream(async (_, prompt) => {
      if (labelOf(prompt) === "BAD") { if (user_) controller.abort(); return { stopReason: "length" }; }
      await new Promise((done) => setTimeout(done, 5));
      return { stopReason: "aborted", content: [{ type: "text", text: "PARTIAL" }] };
    });
    await assert.rejects(foldCompaction(preparation([big("BAD"), big("OK"), big("OK")]), options(stream, { signal: controller.signal, onProgress: (done) => progress.push(done) })));
    await new Promise((done) => setTimeout(done, 20));
    assert.deepEqual(progress, [0]);
  }
});

test("a failed, truncated, empty, or tool-calling answer rejects, also in one segment of several", async () => {
  const bad = [{ stopReason: "length" }, { stopReason: "error", errorMessage: "ValidationException: bad request" }, "", "  \n", { content: [{ type: "toolCall", id: "1", name: "bash", arguments: {} }] }];
  for (const answer of bad) {
    await assert.rejects(foldCompaction(preparation([user("a")]), options(scriptedStream([answer]).stream)));
    await assert.rejects(foldCompaction(preparation([big("ONE"), big("TWO"), big("THREE")]), options(scriptedStream((_, prompt) => (labelOf(prompt) === "TWO" ? answer : "s")).stream)));
  }
});

test("an empty answer rejects although pi appends file lists to it", async () => {
  for (const lists of [files(["r"]), files([], ["e"])]) await assert.rejects(foldCompaction(preparation([user("a")], { fileOps: lists }), options(scriptedStream([""]).stream)), /empty summary/);
});

test("an empty span rejects", async () => {
  await assert.rejects(foldCompaction(preparation([]), options(scriptedStream([]).stream)), /nothing to summarize/);
});

test("a dropped connection is tried again", async () => {
  const { stream, requests } = scriptedStream([{ stopReason: "error", errorMessage: "terminated" }, "s"]);
  assert.equal((await foldCompaction(preparation([user("a")]), options(stream))).summary, "s");
  assert.equal(requests.length, 2);
});

test("one failure aborts the requests that still run and starts no other", async () => {
  const { stream, requests } = scriptedStream((_, prompt) => (labelOf(prompt) === "BAD" ? { stopReason: "length" } : new Promise(() => {})));
  await assert.rejects(foldCompaction(preparation([big("BAD"), ...Array.from({ length: 12 }, () => big("OK"))]), options(stream)));
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(requests.length, 8);
  assert.ok(requests.every((r) => r.options.signal.aborted));
});

test("an abort by the user reaches every request and starts no other", async () => {
  const controller = new AbortController();
  const { stream, requests } = scriptedStream(() => { controller.abort(); return "s"; });
  await assert.rejects(foldCompaction(preparation(Array.from({ length: 12 }, () => big("A"))), options(stream, { signal: controller.signal })));
  assert.ok(requests.length <= 8);
  assert.ok(requests.every((r) => r.options.signal.aborted));
});

test("the preparation is left as it was", async () => {
  const input = preparation([user("a"), assistant("", ["c"]), result("y".repeat(9_000))], { fileOps: files(["r"], ["e"]) });
  const copy = structuredClone(input);
  await foldCompaction(input, options(scriptedStream(["s"]).stream));
  assert.deepEqual(input, copy);
});

test("usage adds field by field and keeps the optional splits", () => {
  const u = (k) => ({ input: k, output: 2 * k, cacheRead: 3 * k, cacheWrite: 4 * k, cacheWrite1h: 5 * k, reasoning: 6 * k, imageOutput: 7 * k, totalTokens: 8 * k, cost: { input: k, output: 2 * k, cacheRead: 3 * k, cacheWrite: 4 * k, total: 5 * k } });
  assert.equal(addUsage(undefined, undefined), undefined);
  assert.deepEqual(addUsage(u(1), undefined), u(1));
  assert.deepEqual(addUsage(undefined, u(1)), u(1));
  assert.deepEqual(addUsage(u(1), u(2)), u(3));
  assert.deepEqual(addUsage(usage(1), usage(2)), usage(3));
  assert.equal(addUsage(usage(1), { ...usage(1), reasoning: 5 }).reasoning, 5);
});
