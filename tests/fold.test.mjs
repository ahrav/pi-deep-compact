import assert from "node:assert/strict";
import { mock, test } from "node:test";
import fc from "fast-check";
import { addUsage, fileLists, foldCompaction, formOf, joinParts, NEW_SHARE, splitFileLists } from "../extensions/deep-compact/fold.ts";
import { GROUPS, joinPlainly, pick, tidy } from "../extensions/deep-compact/join.ts";
import { keyOf, plan, SEGMENT_CHARS, segment, segmentLimit, sizer, TOOL_RESULT_CHARS, widenToolResults } from "../extensions/deep-compact/spans.ts";
import { Stopped, sender } from "../extensions/deep-compact/stops.ts";
import { assistant, bedrockPayload, files, MODEL, preparation, promptOf, result, scriptedStream, serialize, usage, user } from "./support.mjs";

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


/** What pi's serializer makes of a tool result, with its pieces joined again. */
const seenOf = (value) => serialize(widenToolResults([result(value)])).split("\n\n[Tool result]: ").join("").replace(/^\[Tool result\]: /, "");

test("widening gives pi's serializer the whole tool result up to the cap, and both ends of a longer one", () => {
  fc.assert(fc.property(longText, (value) => {
    const seen = seenOf(value);
    if (value.length <= TOOL_RESULT_CHARS) return void assert.equal(seen, value);
    const [head, tail] = [value.slice(0, TOOL_RESULT_CHARS / 2), value.slice(-TOOL_RESULT_CHARS / 2)];
    assert.equal(seen, `${head}\n[... ${value.length - TOOL_RESULT_CHARS} characters left out here ...]\n${tail}`);
  }), { numRuns: 200 });
});

test("the end of a long command output reaches the notes, and no cut stands inside a line", () => {
  const lines = Array.from({ length: 1_200 }, (_, i) => `test ${i} ... ok (${i * 7} ms)`);
  const log = [...lines, "error[E0308]: mismatched types", "test result: FAILED. 1199 passed; 1 failed", "[Full output: /tmp/pi-bash-1.log]"].join("\n");
  assert.ok(log.length > TOOL_RESULT_CHARS);
  const seen = seenOf(log);
  for (const line of ["test 0 ... ok (0 ms)", "error[E0308]: mismatched types", "test result: FAILED. 1199 passed; 1 failed", "[Full output: /tmp/pi-bash-1.log]"]) assert.ok(seen.includes(line), line);
  const whole = new Set(log.split("\n"));
  const left = seen.split("\n").filter((line) => !whole.has(line));
  assert.equal(left.length, 1);
  assert.equal(Number(/^\[\.\.\. (\d+) characters left out here \.\.\.\]$/.exec(left[0])[1]) + seen.length - left[0].length - 1, log.length);
  for (const piece of widenToolResults([result(log)]).map(resultText).slice(0, -1)) assert.ok(piece.endsWith("\n"));
});

test("no cut parts a character that takes two code units", () => {
  for (const [before, after] of [[1_999, 3_000], [9_999, 15_000], [19_999, 9_999], [3_999, 0], [1_998, 3_000]]) {
    const value = `${"a".repeat(before)}😀${"b".repeat(after)}`;
    const pieces = widenToolResults([result(value)]).map(resultText);
    assert.ok(pieces.every((piece) => piece.isWellFormed() && piece.length <= 2_000));
    const joined = pieces.join("");
    assert.ok(value.length <= TOOL_RESULT_CHARS ? joined === value : joined.startsWith("a".repeat(9_999)) && joined.includes("characters left out here") && joined.isWellFormed());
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

test("an image of a tool or of the user leaves a line that names it", () => {
  const image = { type: "image", data: "AAAA", mimeType: "image/png" };
  const mark = "[An image stands here (image/png). Its content is not in this text.]";
  const long = { ...result("x"), content: [{ type: "text", text: "q".repeat(1_500) }, image, { type: "text", text: "r".repeat(1_500) }] };
  assert.equal(widenToolResults([long]).map(resultText).join(""), `${"q".repeat(1_500)}\n${mark}\n${"r".repeat(1_500)}`);
  for (const message of [{ ...result("x"), content: [image] }, { ...user("x"), content: [{ type: "text", text: "see" }, image] }, { role: "custom", customType: "c", display: true, timestamp: 1, content: [image] }]) {
    const copy = structuredClone(message);
    assert.ok(serialize(widenToolResults([message])).includes(mark), message.role);
    assert.ok(!serialize([message]).includes("image"), message.role);
    assert.deepEqual(message, copy);
  }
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

const options = (stream, more = {}) => ({ model: MODEL, effort: "high", maxChars: 40_000, timeLimitMs: 60_000, stream, ...more });
const big = (label) => user(`${label} ${"x".repeat(150_000)}`);
/** A window in which each `big` message needs a segment of its own, so that a span can make more than eight. */
const NARROW = { ...MODEL, contextWindow: 130_000 };
const labelOf = (prompt) => /\[User\]: ([A-Z]+) /.exec(prompt)?.[1];
const isShort = (prompt) => prompt.startsWith("<checkpoint>");
const HEADINGS = GROUPS.flatMap((group) => group.headings);
/** The sections that a request to shorten asks for. */
const asked = (prompt) => HEADINGS.filter((heading) => prompt.split("Other writers write")[0].split("in this order:")[1].includes(heading));
const write = (prompt, text) => asked(prompt).map((heading) => `${heading}\n${text}`).join("\n\n");
const NOTE = (label) => HEADINGS.map((heading) => `${heading}\n- ${label} ${heading.slice(3)}`).join("\n\n");
/** Answers each request for notes with NOTE and each request to shorten with its sections. */
const both = (_, prompt) => (isShort(prompt) ? write(prompt, "- shorter") : NOTE(labelOf(prompt) ?? "short"));
/** An earlier part of SIZE characters or a little more. */
const old = (label, size) => HEADINGS.map((heading) => `${heading}\n${`- ${label} ${heading.slice(3)} kept\n`.repeat(Math.ceil(size / 6 / 28))}`).join("\n");

test("the notes on each segment stand whole, as the parts of the summary, in the order of the segments", async () => {
  const delays = { ONE: 30, TWO: 1, THREE: 15 };
  const { stream, requests } = scriptedStream(async (i, prompt) => { await new Promise((done) => setTimeout(done, delays[labelOf(prompt)] ?? 0)); return both(i, prompt); });
  const progress = [];
  const out = await foldCompaction(
    preparation([big("ONE"), big("TWO")], { turnPrefixMessages: [big("THREE")], isSplitTurn: true, previousSummary: "BEFORE", fileOps: files(["r.md"], ["e.ts"]) }),
    options(stream, { earlier: ["BEFORE"], focus: "PORTS", onProgress: (done, count) => progress.push([done, count]) }),
  );
  assert.deepEqual(requests.map((r) => labelOf(r.prompt)).sort(), ["ONE", "THREE", "TWO"]);
  for (const r of requests) {
    assert.ok(r.prompt.includes("Keep the rules of the work complete.") && r.prompt.includes("PORTS") && !r.prompt.includes("BEFORE"));
    assert.equal(r.options.reasoning, "high");
    assert.equal(r.prompt.match(/\[User\]: /g).length, 1);
  }
  const parts = ["BEFORE", NOTE("ONE"), NOTE("TWO"), NOTE("THREE")];
  assert.equal(out.summary, `${joinParts(parts)}\n\n<read-files>\nr.md\n</read-files>\n\n<modified-files>\ne.ts\n</modified-files>`);
  assert.deepEqual(out.details, { readFiles: ["r.md"], modifiedFiles: ["e.ts"], parts });
  assert.equal(out.firstKeptEntryId, "kept");
  assert.equal(out.tokensBefore, 123);
  assert.equal(out.usage.cost.total, 2 * (1 + 2 + 3));
  assert.deepEqual(progress, [[0, 3], [1, 3], [2, 3], [3, 3]]);
});

test("a shortened text past its limit is cut, and the parts behind it stay byte for byte", async () => {
  const over = (prompt) => { const words = Number(/Write at most (\d+) words/.exec(prompt)[1]); return write(prompt, "- a shortened line\n".repeat(Math.ceil((words * 6 * 1.2) / asked(prompt).length / 19))); };
  const { stream } = scriptedStream((i, prompt) => (isShort(prompt) ? over(prompt) : both(i, prompt)));
  const parts = [old("A", 30_000), old("B", 30_000), old("C", 12_000)];
  const out = await foldCompaction(preparation([big("ONE"), big("TWO")]), options(stream, { earlier: parts }));
  assert.deepEqual(out.details.parts.slice(1), [parts[2], NOTE("ONE"), NOTE("TWO")]);
  assert.ok(out.summary.length <= 40_000 && out.summary.length > 38_000);
  // Notes that are too long leave less than a quarter to an old part, and that is enough for this one.
  const long = scriptedStream((_, prompt) => `## Goal\n${`- ${labelOf(prompt)} line\n`.repeat(1_500)}`);
  const whole = await foldCompaction(preparation([big("ONE"), big("TWO")]), options(long.stream, { earlier: [old("A", 9_000)] }));
  assert.ok(whole.summary.length <= 40_000);
});

test("a line that names a stretch with no notes outlives each later cut", async () => {
  const late = scriptedStream((i, prompt, signal) => (labelOf(prompt) === "TWO" ? slow(`## Progress\n${"- half a line\n".repeat(2_500)}`)(i, prompt, signal) : both(i, prompt)));
  let out = await foldCompaction(preparation([big("ONE"), { ...big("TWO"), timestamp: Date.UTC(2026, 0, 2) }]), options(late.stream, { timeLimitMs: 6_000, maxChars: 20_000, sessionFile: "/s/x.jsonl" }));
  const named = "messages from 2026-01-02T00:00 to 2026-01-02T00:00 UTC here. Those messages stand in /s/x.jsonl.";
  assert.ok(out.summary.includes(named) && out.summary.length <= 20_000);
  for (const fails of [false, true, true]) {
    const { stream } = scriptedStream((i, prompt) => { if (!isShort(prompt)) return `## Progress\n${"- a line of the notes\n".repeat(450)}`; if (fails) throw new Error("no model"); return both(i, prompt); });
    out = await foldCompaction(preparation([user("next")]), options(stream, { earlier: out.details.parts, maxChars: 20_000 }));
    assert.equal(out.summary.split(named).length, 2, String(fails));
    assert.ok(out.summary.length <= 20_000 && joinParts(out.details.parts).length <= 20_000);
  }
});

test("omission lines past their number or their room are counted in one line", async () => {
  const line = (n) => `- The time limit ended the notes on the messages from ${n} here. Those messages stand in /s/${"d".repeat(180)}.jsonl.`;
  for (const [maxChars, size] of [[4_000, 200], [40_000, 40_000]]) {
    let earlier = [`## Progress\n${"- x\n".repeat(size / 4)}${Array.from({ length: 13 }, (_, i) => line(i)).join("\n")}`];
    for (let round = 0; round < 3; round++) {
      const out = await foldCompaction(preparation([user("next")]), options(scriptedStream((i, prompt) => (isShort(prompt) ? both(i, prompt) : `## Progress\n${"- a line of the notes\n".repeat(maxChars / 40)}`)).stream, { earlier, maxChars }));
      earlier = out.details.parts;
      assert.ok(out.summary.length <= maxChars && joinParts(earlier).length <= maxChars);
      const [, older = 0] = /the messages of (\d+) earlier stretches/.exec(out.summary) ?? [];
      assert.equal(Number(older) + out.summary.split("Those messages stand in").length - 1, 13, `${maxChars} ${round}`);
    }
  }
});

test("a single note that fits without a preface is not cut", async () => {
  const note = `## Goal\n${"- ab\n".repeat(3_970)}`.trim();
  assert.ok(note.length > 19_830 && note.length <= 20_000);
  assert.equal((await foldCompaction(preparation([user("a")]), options(scriptedStream([note]).stream, { maxChars: 20_000 }))).summary, note);
});

test("a part with hundreds of headings holds its limit", () => {
  const many = Array.from({ length: 200 }, (_, i) => `## Item ${i}\n- a line of this item`).join("\n");
  assert.ok(tidy(many, 3_822).length <= 3_822 && tidy(many, 3_822).includes("Item 60"));
});

test("one part has no heading of its own", async () => {
  const { stream, requests } = scriptedStream(() => "## Goal\n- one");
  const out = await foldCompaction(preparation([user("a")]), options(stream));
  assert.equal(requests.length, 1);
  assert.equal(out.summary, "## Goal\n- one");
});

test("past the bound the oldest parts are shortened, and the newest ones and the new notes stay byte for byte", async () => {
  const { stream, requests } = scriptedStream(both);
  const parts = [old("A", 30_000), old("B", 30_000), old("C", 12_000)];
  const out = await foldCompaction(preparation([big("ONE"), big("TWO")]), options(stream, { earlier: parts }));
  const short = requests.filter((r) => isShort(r.prompt));
  assert.deepEqual(short.flatMap((r) => asked(r.prompt)), HEADINGS);
  for (const { prompt } of short) {
    const [checkpoint, notes] = prompt.split("</checkpoint>");
    assert.ok(checkpoint.includes("- A Goal kept") && checkpoint.includes("- B Goal kept") && !checkpoint.includes("- C Goal kept"));
    assert.ok(notes.indexOf("- ONE Goal") > 0 && notes.indexOf("- ONE Goal") < notes.indexOf("- TWO Goal"));
  }
  assert.deepEqual(out.details.parts, [HEADINGS.map((heading) => `${heading}\n- shorter`).join("\n\n"), parts[2], NOTE("ONE"), NOTE("TWO")]);
  assert.equal(out.summary, joinParts(out.details.parts));
});

test("the summary holds its bound whatever the model writes and however many files were touched", async () => {
  const long = (heading) => `${heading}\n${Array.from({ length: 9_000 }, (_, i) => `- line ${i} of the notes`).join("\n")}`;
  const touched = Array.from({ length: 2_000 }, (_, i) => `/some/long/path/to/a/file-${i}.ts`);
  for (const maxChars of [4_000, 30_000, 40_000]) for (const messages of [[user("a")], [big("ONE"), big("TWO")]]) {
    const { stream } = scriptedStream((_, prompt) => (isShort(prompt) ? asked(prompt) : HEADINGS).map(long).join("\n"));
    const out = await foldCompaction(preparation(messages, { fileOps: files(touched, touched.slice(0, 900)) }), options(stream, { maxChars, earlier: ["e".repeat(200_000), old("A", 100_000)] }));
    assert.ok(out.summary.length <= maxChars, `${out.summary.length} > ${maxChars}`);
    assert.ok(out.summary.length > maxChars * 0.7);
    assert.equal(out.details.readFiles.length + out.details.modifiedFiles.length, 2_000);
    assert.match(out.summary, /\[\d+ more\]\n<\/modified-files>$/);
    for (const heading of HEADINGS) assert.ok(out.summary.includes(heading), heading);
  }
});

test("nine compactions in a row stay inside the bound, and what they store does too", async () => {
  let earlier = [];
  for (let round = 0; round < 9; round++) {
    const { stream } = scriptedStream((_, prompt) => (isShort(prompt) ? write(prompt, `- ${prompt.length} ${"w ".repeat(20_000)}`) : NOTE("x").repeat(20)));
    const out = await foldCompaction(preparation([big("ONE"), big("TWO")]), options(stream, { earlier, maxChars: 30_000 }));
    assert.ok(out.summary.length <= 30_000);
    earlier = out.details.parts;
    assert.ok(joinParts(earlier).length <= 30_000);
  }
});

/** An answer that ends only with its signal, and then holds TEXT. */
const slow = (text) => (_index, _prompt, signal) => new Promise((done) => signal.addEventListener("abort", () => done({ stopReason: "aborted", content: [{ type: "text", text }] }), { once: true }));

test("behind the time limit the notes written by then count, and the summary says what is missing and where it stands", async () => {
  const { stream } = scriptedStream((i, prompt, signal) => (labelOf(prompt) === "TWO" ? slow("## Next Steps\n1. half")(i, prompt, signal) : both(i, prompt)));
  const start = Date.now();
  const out = await foldCompaction(preparation([big("ONE"), big("TWO"), big("THREE")]), options(stream, { timeLimitMs: 6_000, sessionFile: "/s/x.jsonl" }));
  assert.ok(Date.now() - start < 6_000);
  assert.ok(out.summary.includes("- ONE Goal") && out.summary.includes("1. half") && out.summary.includes("- THREE Goal"));
  assert.match(out.summary, /The time limit ended the notes on the messages from .* here\. Those messages stand in \/s\/x\.jsonl\./);
});

test("a request to shorten that the time limit ends is made from the parts", async () => {
  const { stream } = scriptedStream((i, prompt, signal) => (isShort(prompt) ? slow("## Goal\n- half a jo")(i, prompt, signal) : both(i, prompt)));
  const start = Date.now();
  const out = await foldCompaction(preparation([big("ONE"), big("TWO")]), options(stream, { timeLimitMs: 6_000, earlier: [old("A", 60_000)] }));
  assert.ok(Date.now() - start < 6_000);
  assert.ok(!out.summary.includes("half a jo") && out.summary.length <= 40_000);
  for (const heading of HEADINGS) assert.ok(out.details.parts[0].includes(`${heading}\n`) && out.details.parts[0].includes(`- A ${heading.slice(3)} kept`), heading);
  assert.deepEqual(out.details.parts.slice(1), [NOTE("ONE"), NOTE("TWO")]);
});

test("a request that ignores its abort does not hold the compaction", async () => {
  const { stream } = scriptedStream((i, prompt) => (labelOf(prompt) === "TWO" ? new Promise(() => {}) : both(i, prompt)));
  const start = Date.now();
  const out = await foldCompaction(preparation([big("ONE"), big("TWO")]), options(sender({ stream }), { timeLimitMs: 5_000 }));
  assert.ok(Date.now() - start < 5_000);
  assert.match(out.summary, /The time limit ended the notes/);
});

test("no notes at all inside the limit is a failure", async () => {
  const { stream } = scriptedStream(slow(""));
  await assert.rejects(foldCompaction(preparation([big("ONE"), big("TWO")]), options(stream, { timeLimitMs: 3_500 })), /time limit/);
});

/** Runs a compaction that shortens. EACH is told of each request to shorten, by its number among them, and gives a promise of its answer. */
async function shortening(each) {
  const sent = [];
  const { stream } = scriptedStream(both);
  const out = await foldCompaction(preparation([big("ONE"), big("TWO")]), options(async (model, context, given) => {
    if (!isShort(promptOf(context))) return stream(model, context, given);
    const request = { context, options: given, prompt: promptOf(context) };
    await each(sent.push(request) - 1, request);
    return stream(model, context, given);
  }, { earlier: [old("A", 60_000)] }));
  return { out, sent };
}

test("the requests to shorten share one system prompt that Bedrock caches, and one goes ahead of the other four", async () => {
  let begun = false;
  const { out, sent } = await shortening(async (n, { options }) => {
    if (n > 0) return void assert.ok(begun, "it starts behind the first answer's first event");
    await new Promise((done) => setTimeout(done, 40));
    begun = true;
    options.onProviderStreamEvent({}, MODEL);
    await new Promise((done) => setTimeout(done, 40));
  });
  assert.deepEqual(out.details.parts[0], HEADINGS.map((heading) => `${heading}\n- shorter`).join("\n\n"));
  assert.equal(sent.length, 5);
  const payloads = await Promise.all(sent.map(({ context, options: { cacheRetention, sessionId, reasoning } }) => bedrockPayload(context, { cacheRetention, sessionId, reasoning })));
  for (const { system, messages, toolConfig } of payloads) {
    assert.deepEqual(system, payloads[0].system);
    assert.ok(system[0].text.includes("- A Goal kept") && system[0].text.includes("- TWO Goal"));
    assert.deepEqual(system[1], { cachePoint: { type: "default" } });
    assert.equal(toolConfig, undefined);
    assert.ok(JSON.stringify(messages).length < 5_000);
  }
  assert.equal(new Set(sent.map(({ options }) => options.sessionId)).size, 1);
});

test("where the first request to shorten does not begin, the others go without the cache", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    let open;
    const run = shortening((n) => (n === 0 ? new Promise((done) => { open = done; }) : undefined));
    while (!open) await new Promise((next) => setImmediate(next));
    mock.timers.tick(15_000);
    setTimeout(open, 1);
    setImmediate(() => mock.timers.tick(1));
    const { sent } = await run;
    assert.deepEqual(sent.map(({ options }) => options.cacheRetention), ["short", "none", "none", "none", "none"]);
  } finally {
    mock.timers.reset();
  }
});

test("a stopped request to shorten ends the compaction, and a faulty one is made from the parts", async () => {
  const run = (error) => foldCompaction(preparation([big("ONE"), big("TWO")]), options(async (model, context, given) => {
    const { stream } = scriptedStream(both);
    if (isShort(promptOf(context))) throw error;
    return stream(model, context, given);
  }, { earlier: [old("A", 60_000)] }));
  await assert.rejects(run(new Stopped("no")), Stopped);
  assert.ok((await run(new Error("no model"))).summary.includes("- A Goal kept"));
});

test("the strongest stop of a compaction ends it, whichever came first", async () => {
  const ends = { again: { stopReason: "error", errorMessage: "Provider stopped with: content_filtered" }, doubt: "I can't help with that.", closed: { stopReason: "error", errorMessage: "Provider stopped with: refusal" } };
  for (const [first, second] of [["again", "doubt"], ["again", "closed"], ["doubt", "closed"], ["closed", "again"], ["doubt", "again"]]) {
    const { stream } = scriptedStream((_, prompt) => (labelOf(prompt) === "TWO" ? new Promise((done) => setTimeout(() => done(ends[second]), 60)) : ends[first]));
    const kind = [first, second].includes("closed") ? "closed" : "doubt";
    // Each segment has a sender of its own here, so the fold alone weighs the two.
    const senders = { ONE: sender({ stream, stay: true }), TWO: sender({ stream, stay: true }) };
    await assert.rejects(foldCompaction(preparation([big("ONE"), big("TWO")]), options((model, context, more) => senders[labelOf(JSON.stringify(context.messages)) === "TWO" ? "TWO" : "ONE"](model, context, more))), (error) => error instanceof Stopped && error.kind === kind, `${first}, then ${second}`);
  }
});

test("a stop beside another failure is the one that is reported, in either order", async () => {
  const stopped = { stopReason: "error", errorMessage: "Provider stopped with: refusal", rawStopReason: "refusal" };
  const bad = { stopReason: "error", errorMessage: "ValidationException: bad request" };
  for (const [one, two] of [[0, 20], [20, 0], [0, 0]]) {
    const { stream } = scriptedStream(async (_, prompt) => { const first = labelOf(prompt) === "ONE"; await new Promise((done) => setTimeout(done, first ? one : two)); return first ? bad : stopped; });
    await assert.rejects(foldCompaction(preparation([big("ONE"), big("TWO")]), options(sender({ stream, stay: true }))), Stopped);
  }
});

test("a stop at the time limit ends the compaction, and nothing is shortened behind it", async () => {
  const { stream, requests } = scriptedStream((i, prompt, signal) => (labelOf(prompt) === "TWO" ? new Promise((done) => signal.addEventListener("abort", () => setTimeout(() => done({ stopReason: "aborted", rawStopReason: "refusal" }), 100), { once: true })) : both(i, prompt)));
  await assert.rejects(foldCompaction(preparation([big("ONE"), big("TWO")]), options(sender({ stream, stay: true }), { timeLimitMs: 6_000, earlier: [old("A", 60_000)] })), Stopped);
  assert.ok(!requests.some((r) => isShort(r.prompt)));
});

test("no request for notes starts behind their time", async () => {
  const { stream, requests } = scriptedStream((i, prompt, signal) => (isShort(prompt) ? both(i, prompt) : slow("## Goal\n- x")(i, prompt, signal)));
  await foldCompaction(preparation(Array.from({ length: 20 }, () => big("A"))), options(stream, { timeLimitMs: 6_000, model: NARROW }));
  assert.equal(requests.filter((r) => !isShort(r.prompt)).length, 8);
});

test("notes that reach the output limit are asked for once more, at half the length and low effort", async () => {
  const { stream, requests } = scriptedStream((i, prompt) => (i === 0 ? { stopReason: "length" } : both(i, prompt)));
  await foldCompaction(preparation([user("a")]), options(sender({ stream }), { maxChars: 6_000 }));
  assert.deepEqual(requests.map((r) => [Number(/Write no more than (\d+) words/.exec(r.prompt)[1]), r.options.reasoning]), [[1_000, "high"], [500, "low"]]);
});

test("a stretch that exceeds the context window goes out once more at half its size, with both ends of its long texts", async () => {
  const full = { stopReason: "error", errorMessage: "prompt is too long: 260000 tokens > 200000 maximum" };
  const window = { ...MODEL, contextWindow: 200_000 };
  // One answer with fifteen calls is one group, and no cut parts it.
  const calls = Array.from({ length: 15 }, (_, i) => `c${i}`);
  const results = [assistant("", calls), ...calls.map((id) => result(`FIRST${id} ${"tool line\n".repeat(1_900)}LAST${id}`, id))];
  const typed = [user(`GO ${"typed line\n".repeat(30_000)}THE END`)];
  for (const [span, ends] of [[results, calls.flatMap((id) => [`FIRST${id}`, `LAST${id}`])], [typed, ["THE END"]]]) {
    const { stream, requests } = scriptedStream((i, prompt) => (i === 0 ? full : both(i, prompt)));
    const notes = [];
    const out = await foldCompaction(preparation(span), options(sender({ stream }), { model: window, onNote: (note) => notes.push(note) }));
    assert.equal(requests.length, 2);
    assert.ok(requests[1].prompt.length < requests[0].prompt.length / 2 + 6_000, `${requests[0].prompt.length} ${requests[1].prompt.length}`);
    for (const end of ends) assert.ok(requests[1].prompt.includes(end), end);
    assert.equal(out.summary, NOTE(span === typed ? "GO" : "short"));
    assert.equal(notes[0].key, keyOf(span, formOf({})));
  }
  const { stream, requests } = scriptedStream(() => full);
  await assert.rejects(foldCompaction(preparation(results), options(sender({ stream }), { model: window })), /too long/);
  assert.equal(requests.length, 2);
});

test("a request to shorten gives its own sections alone, and one that leaves a section out is made from the parts", async () => {
  const all = HEADINGS.map((heading) => `${heading}\n- all`).join("\n\n"), earlier = [old("A", 60_000)];
  const everything = scriptedStream((i, prompt) => (isShort(prompt) ? all : both(i, prompt)));
  const out = await foldCompaction(preparation([big("ONE"), big("TWO")]), options(everything.stream, { earlier }));
  assert.equal(out.details.parts[0], all);
  const half = scriptedStream((i, prompt) => (isShort(prompt) ? `${asked(prompt)[0]}\n- half` : both(i, prompt)));
  const plain = await foldCompaction(preparation([big("ONE"), big("TWO")]), options(half.stream, { earlier }));
  const [{ headings }] = GROUPS;
  assert.ok(headings.length > 1 && !plain.summary.includes(`${headings[0]}\n- half`));
  for (const heading of headings) assert.ok(plain.summary.includes(`- A ${heading.slice(3)} kept`), heading);
  // A heading with nothing below it counts as left out.
  assert.equal(pick("## Goal\n\n## Progress\n- x", ["## Goal", "## Progress"]), undefined);
});

test("notes past the bound keep their last sections", async () => {
  const long = HEADINGS.map((heading) => `${heading}\n${"- a line of the notes\n".repeat(900)}- last of ${heading.slice(3)}`).join("\n\n");
  const out = await foldCompaction(preparation([user("a")]), options(scriptedStream([long]).stream, { maxChars: 20_000 }));
  assert.ok(out.summary.length <= 20_000);
  assert.ok(out.summary.length > 19_000);
  for (const heading of HEADINGS) { assert.equal(out.summary.split(`${heading}\n`).length, 2, heading); assert.ok(out.summary.includes(`- last of ${heading.slice(3)}`), heading); }
});

test("a shortened text keeps a section of a name of its own, and leaves the sections of the others", () => {
  assert.equal(pick("intro\n## Critical Context\n- a\n## Environment\n- port 8080\n## Goal\n- not mine\n### x\n## Critical Context\n- b", ["## Critical Context"]), "## Critical Context\n- a\n### Environment\n- port 8080\n- b");
  assert.equal(pick("## Environment\n- port 8080\n\n## Critical Context\n- a", ["## Critical Context"]), "## Critical Context\n### Environment\n- port 8080\n- a");
});

test("a request to shorten that ends on its length is asked for once more, and then made from the parts", async () => {
  for (const times of [1, 9]) {
    const seen = {};
    const { stream, requests } = scriptedStream((i, prompt) => { if (!isShort(prompt)) return both(i, prompt); const key = asked(prompt)[0]; seen[key] = (seen[key] ?? 0) + 1; return seen[key] <= times ? { stopReason: "length" } : both(i, prompt); });
    const out = await foldCompaction(preparation([big("ONE"), big("TWO")]), options(sender({ stream }), { earlier: [old("A", 60_000)] }));
    assert.equal(requests.filter((r) => isShort(r.prompt)).length, 2 * GROUPS.length);
    assert.ok(out.summary.includes(times === 1 ? "- shorter" : "- A Goal kept"));
  }
});

test("notes that end on their length twice fail the compaction", async () => {
  const { stream, requests } = scriptedStream(() => ({ stopReason: "length" }));
  await assert.rejects(foldCompaction(preparation([user("a")]), options(sender({ stream }))), /length/);
  assert.equal(requests.length, 2);
});



test("an item is the same only with its own lines and under its own sub-heading", () => {
  const plain = (...notes) => joinPlainly(notes.map((note) => `## Progress\n${note}`), ["## Progress"], 2_000);
  assert.equal(plain("### API\n- tests pass\n### UI\n- tests pass"), "## Progress\n### API\n- tests pass\n### UI\n- tests pass");
  assert.equal(plain("- Use port 8080\n- Cache\n  - status: rejected", "- Cache\n  - status: accepted"), "## Progress\n- Use port 8080\n- Cache\n  - status: rejected\n- Cache\n  - status: accepted");
  assert.equal(plain("- same\n  - sub\n- one", "- same\n  - sub\n- two"), "## Progress\n- one\n- same\n  - sub\n- two");
});

test("a section whose last line is longer than its room keeps its first lines", () => {
  const out = tidy(`## Goal\n- short one\n- short two\n${"x".repeat(5_000)}\n\n## Progress\n- p`, 1_000);
  assert.ok(out.length <= 1_000 && out.includes("- short two") && out.includes("- p"));
});

test("tidying loses nothing that fits, and gives long sections the room that short ones leave", () => {
  const rows = (name, n) => Array.from({ length: n }, (_, i) => `- ${name} ${i}\n  - status: open`).join("\n");
  const body = `## Goal\n- one\n\n## Progress\n${rows("p", 600)}\n\n## Goal\n- two\n\n## Notes\n\`\`\`\ncode\n\`\`\``;
  const whole = tidy(body, 60_000);
  assert.equal(whole.split("## Goal").length, 2);
  assert.equal(whole.match(/status: open/g).length, 600);
  assert.equal(whole.split("```").length, 3);
  const cut = tidy(body, 5_000);
  assert.ok(cut.length <= 5_000 && cut.length > 4_800, String(cut.length));
  assert.ok(cut.includes("- one\n- two") && cut.includes("- p 599") && cut.includes("code"));
  assert.match(cut, /older lines are left out here/);
  const plain = tidy("a line with no heading\n".repeat(900), 5_000);
  assert.ok(plain.length <= 5_000 && plain.startsWith("a line"));
  assert.equal(tidy("just text", 100), "just text");
});

test("a tidied text holds its bound and each heading stands once", () => {
  const part = fc.record({ heading: fc.constantFrom("", ...HEADINGS, "## Other"), lines: fc.array(fc.string({ maxLength: 900, unit: fc.constantFrom("a", "- ", " ", "é", "x") }), { maxLength: 40 }) });
  fc.assert(fc.property(fc.array(part, { maxLength: 9 }), fc.integer({ min: 900, max: 4_000 }), (parts, limit) => {
    const out = tidy(parts.map(({ heading, lines }) => [heading, ...lines].join("\n")).join("\n"), limit);
    assert.ok(out.length <= limit, `${out.length} > ${limit}`);
    const headings = out.split("\n").filter((line) => /^## \S/.test(line));
    assert.equal(new Set(headings).size, headings.length);
  }));
});

test("the plain join leaves a sub-heading with its lines", () => {
  const text = joinPlainly(["## Progress\n### Blocked\n- needs a key", "## Progress\n### Blocked\n- (none)"], ["## Progress"], 1_000);
  assert.equal(text, "## Progress\n### Blocked\n- needs a key\n### Blocked\n- (none)");
});

test("every stretch with no notes is named", async () => {
  const { stream } = scriptedStream((i, prompt, signal) => (labelOf(prompt) === "OK" ? NOTE("OK").repeat(40) : isShort(prompt) ? write(prompt, "- w ".repeat(9_000)) : slow("")(i, prompt, signal)));
  const input = [big("OK"), ...Array.from({ length: 7 }, (_, i) => ({ ...big("LOST"), timestamp: Date.UTC(2026, 0, i + 1) }))];
  const out = await foldCompaction(preparation(input), options(stream, { timeLimitMs: 6_000, maxChars: 6_000 }));
  assert.ok(out.summary.length <= 6_000);
  for (let day = 1; day <= 7; day++) assert.ok(out.summary.includes(`messages from 2026-01-0${day}`), String(day));
});

test("at most eight requests run at once", async () => {
  let running = 0, peak = 0;
  const { stream, requests } = scriptedStream(async (i, prompt) => { peak = Math.max(peak, ++running); await new Promise((done) => setTimeout(done, 5)); running--; return both(i, prompt); });
  await foldCompaction(preparation(Array.from({ length: 20 }, () => big("A"))), options(stream, { model: NARROW }));
  assert.equal(requests.length, 20);
  assert.equal(peak, 8);
});

test("a long span makes at most eight even segments, so its notes take one round", async () => {
  // About 750,000 tokens of transcript: nine segments of 200,000 characters.
  const span = Array.from({ length: 170 }, (_, i) => user(`${i} ${"x".repeat(10_000)}`));
  const { stream, requests } = scriptedStream(both);
  await foldCompaction(preparation(span), options(stream, { maxChars: 150_000 }));
  assert.equal(segment(span, SEGMENT_CHARS).length, 9);
  assert.equal(requests.length, 8);
  const sizes = requests.map((r) => r.prompt.length);
  assert.ok(Math.max(...sizes) - Math.min(...sizes.slice(0, -1)) <= 10_100, sizes.join(" "));
  assert.ok(Math.max(...sizes) < 1.1 * (170 * 10_000) / 8 + 10_000);
});

test("a plan holds each message once and in order, takes a held note only for its own text, and keeps to its number of segments", () => {
  const short = fc.array(message, { minLength: 1, maxLength: 25 });
  fc.assert(fc.property(short, short, fc.integer({ min: 1, max: 6_000 }), fc.array(fc.boolean(), { maxLength: 25 }), (span, later, limit, keep) => {
    const form = "f", given = { form, contextWindow: 0, most: 3, sizeOf: sizer() };
    let at = 0;
    const held = segment(span, limit).map((messages) => ({ at: (at += messages.length) - messages.length, count: messages.length, key: keyOf(messages, form), text: `note ${at}` })).filter((_, i) => keep[i]);
    // The session has grown since, and the new messages begin with no tool result.
    const grown = [...span, user("next"), ...later];
    const parts = plan(grown, held, given);
    assert.deepEqual(parts.flatMap(({ messages }) => messages), grown);
    assert.deepEqual(parts.map((part) => part.at), parts.map((_, i) => parts.slice(0, i).reduce((sum, { messages }) => sum + messages.length, 0)));
    assert.deepEqual(parts.filter((part) => part.held).map((part) => part.held), held.map(({ text }) => text));
    const bare = parts.filter((part) => part.held === undefined);
    const runs = bare.filter((part) => { const i = parts.indexOf(part); return i === 0 || parts[i - 1].held !== undefined; });
    assert.ok(bare.length <= Math.max(3, runs.length), `${bare.length} segments`);
    // Under another form, or behind a change of the text, no note is taken.
    assert.ok(plan(grown, held, { ...given, form: "g" }).every((part) => part.held === undefined));
    const other = grown.map((m) => (m.role === "user" ? user(`${m.content}!`) : m));
    for (const part of plan(other, held, given)) if (part.held) assert.ok(part.messages.every((m) => m.role !== "user"));
  }), { numRuns: 200 });
});

test("the length of the notes follows the length of their stretch", async () => {
  const { stream, requests } = scriptedStream(both);
  const held = [user(`HELD ${"x".repeat(100_000)}`)];
  const note = { at: 0, count: 1, key: keyOf(held, formOf({})), text: NOTE("HELD") };
  // A long stretch, and behind a held note a short one.
  await foldCompaction(preparation([...held, user("tail")]), options(stream, { held: [note], maxChars: 40_000 }));
  const words = (prompt) => Number(/Write no more than (\d+) words/.exec(prompt)[1]);
  assert.equal(requests.length, 1);
  assert.ok(words(requests[0].prompt) >= 2_000 / 6 - 1 && words(requests[0].prompt) < 400, String(words(requests[0].prompt)));
});

test("every message of the span reaches exactly one request, whole up to the cap", async () => {
  await fc.assert(fc.asyncProperty(messages.filter((m) => m.length > 0), fc.nat(25), async (input, cut) => {
    const { stream, requests } = scriptedStream(both);
    await foldCompaction(preparation(input.slice(0, cut), { turnPrefixMessages: input.slice(cut) }), options(stream, { model: { ...MODEL, contextWindow: 3_000 } }));
    const bodies = requests.filter((r) => !isShort(r.prompt)).map((r) => r.prompt.slice("<conversation>\n".length, r.prompt.indexOf("\n</conversation>")));
    assert.equal(bodies.filter(Boolean).join("\n\n"), serialize(widenToolResults(input)));
  }), { numRuns: 60 });
});

test("a model that states no window gets the segments of a large one", async () => {
  const { stream, requests } = scriptedStream(both);
  await foldCompaction(preparation(Array.from({ length: 50 }, () => user("short"))), options(stream, { model: { ...MODEL, contextWindow: 0 } }));
  assert.equal(requests.length, 1);
});

test("nothing is reported and no partial text is taken after a failure or an abort by the user", async () => {
  for (const user_ of [false, true]) {
    const controller = new AbortController(), progress = [];
    const { stream } = scriptedStream(async (_, prompt) => {
      if (labelOf(prompt) === "BAD") { if (user_) controller.abort(); return { stopReason: "error", errorMessage: "ValidationException: bad request" }; }
      await new Promise((done) => setTimeout(done, 5));
      return { stopReason: "aborted", content: [{ type: "text", text: "PARTIAL" }] };
    });
    await assert.rejects(foldCompaction(preparation([big("BAD"), big("OK"), big("OK")]), options(stream, { signal: controller.signal, onProgress: (done) => progress.push(done) })));
    await new Promise((done) => setTimeout(done, 20));
    assert.deepEqual(progress, [0]);
  }
});

test("an empty span rejects", async () => {
  await assert.rejects(foldCompaction(preparation([]), options(scriptedStream([]).stream)), /nothing to summarize/);
});

test("one failure aborts the requests that still run and starts no other", async () => {
  const { stream, requests } = scriptedStream((_, prompt) => (labelOf(prompt) === "BAD" ? { stopReason: "error", errorMessage: "ValidationException: bad request" } : new Promise(() => {})));
  await assert.rejects(foldCompaction(preparation([big("BAD"), ...Array.from({ length: 12 }, () => big("OK"))]), options(stream, { model: NARROW })));
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(requests.length, 8);
  assert.ok(requests.every((r) => r.options.signal.aborted));
});

test("an abort by the user reaches every request and starts no other", async () => {
  const controller = new AbortController();
  const { stream, requests } = scriptedStream((i, prompt) => { controller.abort(); return both(i, prompt); });
  await assert.rejects(foldCompaction(preparation(Array.from({ length: 12 }, () => big("A"))), options(stream, { signal: controller.signal })));
  assert.ok(requests.length <= 8);
  assert.ok(requests.every((r) => r.options.signal.aborted));
});

test("the preparation is left as it was", async () => {
  const input = preparation([user("a"), assistant("", ["c"]), result("y".repeat(9_000))], { fileOps: files(["r"], ["e"]) });
  const copy = structuredClone(input);
  await foldCompaction(input, options(scriptedStream(both).stream));
  assert.deepEqual(input, copy);
});

test("the notes share the summary's room, and beside earlier parts they leave some of it", async () => {
  for (const [earlier, share] of [[[], 1], [["## Goal\n- before"], NEW_SHARE]]) {
    const { stream, requests } = scriptedStream(both);
    await foldCompaction(preparation([big("ONE"), big("TWO")]), options(stream, { earlier }));
    assert.ok(requests.every((r) => r.prompt.includes(`Write no more than ${Math.floor(Math.floor((40_000 * share) / 2) / 6)} words in all.`)));
  }
});

test("file lists hold their limit and name how many are left out", () => {
  assert.equal(fileLists({ readFiles: [], modifiedFiles: [] }, 100), "");
  const text = fileLists({ readFiles: ["/a", "/b"], modifiedFiles: Array.from({ length: 100 }, (_, i) => `/file-${i}`) }, 400);
  assert.ok(text.length <= 400 + 60);
  assert.match(text, /<read-files>\n\[2 more\]\n<\/read-files>/);
});

test("a file list that is too long keeps the files that were touched last", async () => {
  const call = (name, path) => ({ ...assistant(""), content: [{ type: "toolCall", id: "c", name, arguments: { path } }] });
  const names = Array.from({ length: 60 }, (_, i) => `/src/${"abcdef"[i % 6]}-module-${i}.ts`);
  // The first compaction reads each file once, and the first of them again at the end.
  const touch = (paths) => paths.flatMap((path) => [call("read", path), result("ok")]);
  const span = [user("go"), ...touch(names), ...touch(names.slice(0, 1))];
  const first = await foldCompaction(preparation(span, { fileOps: files(names) }), options(scriptedStream(both).stream, { maxChars: 8_000 }));
  assert.deepEqual(first.details.readFiles, [names[0], ...names.slice(1).reverse()]);
  const listed = (summary) => /<read-files>\n([^<]*)\n\[(\d+) more\]\n<\/read-files>/.exec(summary).slice(1);
  const [kept, left] = listed(first.summary);
  assert.deepEqual(kept.split("\n"), first.details.readFiles.slice(0, 60 - Number(left)));
  // Files of the next span stand ahead of them, also those of a script. A file that was changed is no read file any more.
  const script = { ...result("done"), nestedCalls: { calls: [{ name: "read", arguments: { path: "/new.ts" } }] } };
  const next = [user("go"), call("edit", names[5]), result("ok"), call("codemode", undefined), script];
  const second = await foldCompaction(preparation(next, { fileOps: files(["/new.ts", ...first.details.readFiles], [names[5]]) }), options(scriptedStream(both).stream, { maxChars: 8_000 }));
  assert.deepEqual(second.details.readFiles, ["/new.ts", ...first.details.readFiles.filter((name) => name !== names[5])]);
  assert.deepEqual(second.details.modifiedFiles, [names[5]]);
});

test("a small reserve of pi does not bound the notes", async () => {
  const { stream, requests } = scriptedStream(both);
  await foldCompaction(preparation([user("a")], { settings: { enabled: true, reserveTokens: 1, keepRecentTokens: 1 } }), options(stream));
  assert.equal(requests[0].options.maxTokens, undefined);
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
