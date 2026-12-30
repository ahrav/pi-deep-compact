// Runs evals/run.mjs from end to end with a scripted provider, and checks how it reads sessions and prints results.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { assistant, result, user } from "./support.mjs";
import { loadHistory, render, split, tokensOf } from "../evals/history.mjs";
import { interval, report } from "../evals/report.mjs";
import { watchRequests } from "../evals/requests.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");

/** A session file. Each message hangs on the one before it. */
function write(dir, name, entries) {
  mkdirSync(dir, { recursive: true });
  const lines = entries.map((entry, i) => ({ timestamp: new Date(1_750_000_000_000 + i * 60_000).toISOString(), ...entry, id: `e${i}`, parentId: i > 0 ? `e${i - 1}` : null }));
  writeFileSync(join(dir, name), [{ type: "session", version: 3, id: name, timestamp: lines[0].timestamp, cwd: "/w" }, ...lines].map((line) => JSON.stringify(line)).join("\n"));
  return join(dir, name);
}
const says = (message) => ({ type: "message", message });

test("a session reads as one history across its compactions, with no image, thinking, usage or failed answer", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  const failed = { ...assistant("half an ans", ["gone"]), stopReason: "error" };
  const thinks = assistant("done"); thinks.content.unshift({ type: "thinking", thinking: "hm" });
  const file = write(dir, "a.jsonl", [says(user("one")), says(assistant("", ["c1"])), says(result("out", "c1")), says(failed), says(result("orphan", "gone")), { type: "compaction", summary: "SUM", firstKeptEntryId: "e0", tokensBefore: 9 }, says({ ...user("x"), content: [{ type: "image", data: "AAAA", mimeType: "image/png" }] }), says(thinks), says(user("last"))]);
  const { history, future } = loadHistory(file, 1_000);
  assert.deepEqual(future, []);
  assert.equal(render(history), '[#1 User]: one\n\n[#2 Assistant tool calls]: bash({"command":"c1"})\n\n[#3 Tool result]: out\n\n[#4 User]: [image]\n\n[#5 Assistant]: done\n\n[#6 User]: last');
  assert.ok(history.filter(({ role }) => role === "assistant").every(({ usage }) => usage.totalTokens === 0));
  const cut = loadHistory(file, tokensOf(history.slice(0, 2)) + 1);
  // A result that has no room takes its call along.
  assert.deepEqual([cut.history.length, cut.future.length], [1, 5]);
});

test("a history is cut into even stretches, and a tool result stays with its call", () => {
  const messages = Array.from({ length: 40 }, (_, i) => [user("u".repeat(500)), assistant("", [`c${i}`]), result("r".repeat(500), `c${i}`)]).flat();
  const parts = split(messages, 10);
  assert.equal(parts.length, 10);
  assert.deepEqual(parts.flat(), messages);
  assert.ok(parts.every(([first]) => first.role !== "toolResult"));
  const sizes = parts.map(tokensOf);
  assert.ok(Math.max(...sizes) < 1.5 * Math.min(...sizes), sizes.join(" "));
});

test("the interval of a difference holds its mean, and is a point where all sessions agree", () => {
  assert.deepEqual(interval([4, 4, 4]), [4, 4, 4]);
  const [middle, low, high] = interval([1, 5, 9, 3]);
  assert.ok(low < middle && middle < high && middle === 4.5);
});

test("a change gets a verdict from three sessions on", () => {
  /** A session in which `waiting` waits 9 seconds for each compaction and `now` none, with SHARE of ten answers right for the latter. */
  const session = (share) => {
    const step = (wait) => [{ steps: [{ step: 1, wait, summary: 9, usage: { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, dollars: 1, inputDollars: 1 } }] }];
    const grades = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`q${i}`, { category: "decision", age: 1, given: { waiting: { none: ["correct"] }, now: { none: [i < share ? "correct" : "unknown"] } } }]));
    return { replays: { waiting: step(9), now: step(0) }, checkpoints: { 1: { grades, recall: {}, answers: {} } } };
  };
  const lines = (shares) => report(shares.map(session), ["waiting", "now"], ["decision"]);
  assert.match(lines([10]), /now against waiting: seconds of waiting -9\.0 .*: 1 of the 3 sessions that a verdict needs/);
  assert.match(lines([10, 10, 10]), /seconds of waiting -9\.0 \(-9\.0 to -9\.0\): better\n[\s\S]*answered fully 0\.0 .*: kept within 3 points/);
  assert.match(lines([5, 5, 5]), /answered fully -50\.0 .*: WORSE by more than 3 points/);
  assert.match(lines([10, 10, 5]), /answered fully -16\.7 .*: not settled, take more sessions/);
});

test("two arms are compared on the points and stretches that both have", () => {
  /** `waiting` answers all right after 1 and none after 2, and `now` has no compaction in stretch 2, where a failure cost it 50 seconds. */
  const session = () => {
    const usage = { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, dollars: 1, inputDollars: 1 };
    const step = (number, wait, count = 1) => ({ step: number, by: "command", wait, count, summary: 9, usage, ...(count === 0 && { failure: "gone" }) });
    const grades = (given) => Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`q${i}`, { category: "decision", age: 1, given }]));
    return {
      replays: { waiting: [{ steps: [step(1, 9), step(2, 90)] }], now: [{ steps: [step(1, 4), step(2, 50, 0)] }] },
      checkpoints: { 1: { grades: grades({ waiting: { none: ["correct"] }, now: { none: ["correct"] } }), recall: {}, answers: {} }, 2: { grades: grades({ waiting: { none: ["unknown"] } }), recall: {}, answers: {} } },
    };
  };
  const text = report([session(), session(), session()], ["waiting", "now"], ["decision"]);
  assert.match(text, /now against waiting: seconds of waiting -5\.0 \(-5\.0 to -5\.0\)/);
  assert.match(text, /now against waiting: answered fully 0\.0 \(0\.0 to 0\.0\): kept within 3 points/);
  // The averages of an arm take all of its own points.
  assert.match(text, /\nwaiting +50 /);
  // What a failed stretch cost is in no average, and the failure still counts.
  const cost = (arm) => text.slice(text.indexOf("What one compaction costs")).split("\n").map((line) => line.trim().split(/\s{2,}/)).find(([name]) => name === arm);
  assert.deepEqual([cost("waiting")[1], cost("now")[1]], ["49.5", "4.0"]);
  assert.deepEqual([cost("waiting").at(-1), cost("now").at(-1)], ["0.0", "1.0"]);
});

test("losing one repeat at the harder point does not improve either comparison", () => {
  const usage = { input: 1, cacheRead: 0, cacheWrite: 0, output: 1, dollars: 1, inputDollars: 1 };
  const step = (step, wait, count = 1) => ({ step, wait, count, usage, summary: 1, by: "command" });
  const full = { steps: [step(1, 9), step(2, 90)] }, short = { steps: [step(1, 9), step(2, 90, 0)] };
  const point = (mark, count) => ({ answers: {}, recall: {}, grades: { q: { category: "decision", age: 1, given: { waiting: { none: [mark, mark] }, now: { none: Array(count).fill(mark) } } } } });
  const session = {
    replays: { waiting: [full, full], now: [full, short] },
    checkpoints: { 1: point("correct", 2), 2: point("wrong", 1) },
  };
  const text = report([session, session, session], ["waiting", "now"], ["decision"]);
  assert.match(text, /now against waiting: seconds of waiting 0\.0 \(0\.0 to 0\.0\): no gain shown/);
  assert.match(text, /now against waiting: answered fully 0\.0 \(0\.0 to 0\.0\)/);
  assert.match(text, /\nnow +67 /);
});

test("the rules are compared at the last point alone, and answers with tools by themselves", () => {
  const mark = (category, before, now, tools = "correct") => ({ category, age: 1, given: { "v0.3": { none: [before], tools: ["correct"] }, now: { none: [now], tools: [tools] } } });
  const session = {
    replays: {},
    checkpoints: {
      1: { answers: {}, recall: {}, grades: { c1: mark("constraint", "wrong", "correct"), d1: mark("decision", "wrong", "correct") } },
      2: { answers: {}, recall: {}, grades: { c1: mark("constraint", "correct", "correct"), d1: mark("decision", "correct", "wrong", "wrong") } },
    },
  };
  const text = report([session, session, session], ["v0.3", "now"], ["constraint", "decision"]);
  assert.match(text, /now against v0\.3: answered fully \+25\.0 /);
  assert.match(text, /now against v0\.3: answered fully with tools -25\.0 /);
  assert.match(text, /now against v0\.3: rules after the last compaction 0\.0 /);
});

/** A session of `rounds` rounds with a fact in each, one rule at its start and one in the middle. */
function longSession(dir, rounds, size = 1) {
  const kinds = ["decision", "failed_approach", "open_item", "detail", "constraint", "lifted", "state"];
  return write(dir, "long.jsonl", Array.from({ length: rounds }, (_, i) => [
    says(user(`ROUND ${i + 1}\n${i === 0 ? "SET no-push: Never push to main.\n" : i === rounds / 2 ? "SET no-deps: Add no dependency.\n" : ""}FACT ${kinds[i % kinds.length]} f${i} is v${i}.\n${"words of the user ".repeat(150 * size)}`)),
    says(assistant("I look.", [`c${i}`])), says(result(`row of output ${i}\n`.repeat(150 * size), `c${i}`)), says(assistant(`Done with ${i}.`)),
  ]).flat());
}
const run = (args, dir, window = "400000", more = {}) => spawnSync(process.execPath, [join(ROOT, "evals/run.mjs"), "--provider", join(ROOT, "tests/scripted-provider.mjs"), "--writer", "scripted/m", "--agent", "scripted/m", "--grader", "scripted/m", "--sessions", join(dir, "sessions"), "--min-tokens", "50000", "--count", "1", ...args], {
  encoding: "utf8", env: { ...process.env, HOME: dir, PI_CODING_AGENT_DIR: join(dir, "agent"), SCRIPTED_WRITER: "1", SCRIPTED_EVAL: "1", SCRIPTED_WINDOW: window, PI_OFFLINE: "1", ...more },
});

test("a history that no model reads whole is asked about stretch by stretch, and a commit is an arm", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  // Two stretches of 400,000 tokens. The checker of the scripted provider reads each of them.
  longSession(join(dir, "sessions"), 80, 24);
  const { status, stdout, stderr } = run(["--arms", "v0.3,@c7321b9,@HEAD:ahead", "--out", join(dir, "out"), "--compactions", "2", "--ask-after", "1,2", "--min-tokens", "790000", "--max-tokens", "2000000", "--window", "1000000", "--pace", "0.2"], dir, "1000000");
  assert.equal(status, 0, stdout + stderr);
  assert.doesNotMatch(stdout, /left out|error of an extension/);
  const items = JSON.parse(readFileSync(join(dir, "out/s01/items-2.json"), "utf8"));
  const ids = items.questions.map(({ id }) => Number(id.slice(1)));
  assert.ok(ids.some((id) => id < 100) && ids.some((id) => id > 100) && new Set(ids).size === ids.length);
  assert.ok(items.questions.every(({ id, age }) => age === (Number(id.slice(1)) < 100 ? 2 : 1)));
  // The same commit gives the same answers under both of its names.
  const row = (arm) => stdout.split("\n").find((line) => line.startsWith(`${arm} `)).trim().split(/\s{2,}/).slice(1);
  assert.deepEqual(row("v0.3"), row("@c7321b9"));
  assert.equal(JSON.parse(readFileSync(join(dir, "out/s01/_HEAD_ahead-1/replay.json"), "utf8")).steps.length, 2);
  // The compaction beside the agent comes at the end of the stretch too, so that both arms have about the same words left.
  const place = (arm) => { const lines = readFileSync(join(dir, `out/s01/${arm}/after-1.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line)); return tokensOf(lines.slice(lines.findIndex(({ id }) => id === lines.findLast(({ type }) => type === "compaction").firstKeptEntryId)).flatMap(({ message }) => message ?? [])); };
  assert.ok(place("_HEAD_ahead-1") < place("v0.3-1") + 60_000, `${place("_HEAD_ahead-1")} against ${place("v0.3-1")}`);
});

test("a history that no longer fits the model is left out of the full arm, and one line says where and why", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 80);
  const { status, stdout, stderr } = run(["--arms", "full,recent", "--out", join(dir, "out"), "--compactions", "2", "--ask-after", "1,2,2", "--window", "60000", "--keep-recent", "1000", "--pace", "0.2"], dir, "150000");
  assert.equal(status, 0, stdout + stderr);
  const lines = stdout.split("\n").filter((line) => line.includes("left out"));
  assert.equal(lines.length, 1, stdout);
  assert.match(lines[0], /s01 full-1, answers after 2 is left out: the history has 172799 tokens, and at most 135000 fit the model/);
  const has = (arm) => readdirSync(join(dir, "out/s01", arm)).filter((name) => /^answers-\d-\w+\.json$/.test(name)).sort();
  assert.deepEqual(has("full-1"), ["answers-1-none.json", "answers-1-tools.json"]);
  assert.equal(has("recent-1").length, 4);
  assert.match(readFileSync(join(dir, "out/report.txt"), "utf8"), /Left out.*:\n {2}s01 full-1, answers after 2: the history has 172799 tokens/);
});

const SHORT = ["--compactions", "2", "--ask-after", "1,2,2", "--window", "60000", "--keep-recent", "1000", "--pace", "0.2"];

test("a failed automatic compaction is not retried by hand, and a refusal is not a reply", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 80);
  writeFileSync(join(dir, "flaky.mjs"), `let count = 0;
export default (pi) => pi.on("session_before_compact", ({ preparation }) => ({ compaction: {
  get summary() { if (++count === 1) throw new Error("the first threshold writer failed"); return "TUCKED"; },
  firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore,
} }));`);
  const args = ["--arms", "recent,eidnara", "--eidnara", join(dir, "flaky.mjs"), ...SHORT];
  const check = (out, reason, more = {}) => {
    const result = run([...args, "--out", join(dir, out)], dir, "400000", more);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, reason);
    const place = join(dir, out, "s01/eidnara-1");
    const { steps } = JSON.parse(readFileSync(join(place, "replay.json"), "utf8"));
    assert.equal(steps.length, 1);
    assert.equal(steps[0].count, 0);
    assert.ok(!readdirSync(place).some((name) => /^(after|answers)-/.test(name)));
  };
  check("failed", /eidnara-1, from stretch 1 on is left out: no compaction: Auto-compaction failed: the first threshold writer failed/);
  check("refused", /eidnara-1, from stretch 1 on is left out: turn 1 of \d+ failed: the provider refused a request/, { SCRIPTED_REFUSAL: "Reply with the word OK" });
});

test("an extension may cancel at the threshold and write for the command", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 80);
  writeFileSync(join(dir, "later.mjs"), `export default (pi) => pi.on("session_before_compact", ({ reason, preparation }) => reason === "manual"
    ? { compaction: { summary: "FOLDED", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } } : { cancel: true });`);
  const ran = run(["--arms", "recent,eidnara", "--eidnara", join(dir, "later.mjs"), "--out", join(dir, "out"), ...SHORT], dir);
  assert.equal(ran.status, 0, ran.stderr);
  assert.doesNotMatch(ran.stdout, /left out/i);
  const { steps } = JSON.parse(readFileSync(join(dir, "out/s01/eidnara-1/replay.json"), "utf8"));
  assert.deepEqual(steps.map(({ by, count, failure }) => [by, count, failure]), [["command", 1, undefined], ["command", 1, undefined]]);
});

test("an old replay keeps only the prefix, even if a later cached compaction fell back to pi", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 80);
  writeFileSync(join(dir, "tuck.mjs"), 'export default (pi) => pi.on("session_before_compact", ({ preparation }) => ({ compaction: { summary: "TUCKED", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } }));');
  const args = ["--arms", "recent,pi-tuck", "--pi-tuck", join(dir, "tuck.mjs"), "--out", join(dir, "out"), "--compactions", "3", "--ask-after", "1,2,3", "--window", "60000", "--keep-recent", "1000"];
  const first = run(args, dir);
  assert.equal(first.status, 0, first.stderr);
  // The former version went on behind a failure in stretch 2, also where a second try there brought a summary.
  const file = join(dir, "out/s01/pi-tuck-1/replay.json"), replay = JSON.parse(readFileSync(file, "utf8"));
  Object.assign(replay.steps[1], { failure: "old writer error" });
  replay.steps[2].own = true;
  writeFileSync(file, JSON.stringify(replay));
  const again = run(args, dir);
  assert.equal(again.status, 0, again.stderr);
  const report = readFileSync(join(dir, "out/report.txt"), "utf8");
  assert.match(report, /pi-tuck-1, from stretch 2 on: compaction failed: old writer error/);
  const row = report.split("\n").find((line) => line.startsWith("pi-tuck ")).trim().split(/\s{2,}/);
  assert.notEqual(row[4], "-");
  assert.deepEqual(row.slice(5, 7), ["-", "-"]);
});

test("a compaction that fails ends the replay there: its point gets no answers, and the report names it", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 80);
  // The second compaction fails, and each question meets an error in a handler of the extension.
  writeFileSync(join(dir, "fails.mjs"), `let count = 0;
export default (pi) => {
  pi.on("before_agent_start", () => { throw new Error("no memory here"); });
  pi.on("session_before_compact", ({ preparation }) => ({ compaction: { get summary() { if (++count > 1) throw new Error("the writer is gone"); return "TUCKED"; }, firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } }));
};`);
  const { status, stdout, stderr } = run(["--arms", "recent,pi-tuck", "--pi-tuck", join(dir, "fails.mjs"), "--out", join(dir, "out"), ...SHORT], dir);
  assert.equal(status, 0, stdout + stderr);
  assert.match(stdout, /s01 pi-tuck-1, from stretch 2 on is left out: no compaction: .*the writer is gone/);
  assert.deepEqual(readdirSync(join(dir, "out/s01/pi-tuck-1")).filter((name) => /^(after|answers)-\d.*(?<!job)\.jsonl?$/.test(name) && !name.includes(".job.")).sort(), ["after-1.jsonl", "answers-1-none.json", "answers-1-tools.json"]);
  const report = readFileSync(join(dir, "out/report.txt"), "utf8");
  const row = (title, arm) => report.slice(report.indexOf(title)).split("\n").find((line) => line.startsWith(`${arm} `)).trim().split(/\s{2,}/).slice(1);
  // The columns are: correct, wrong, rules, after 1, after 2.
  assert.deepEqual([row("Answers, in %", "pi-tuck")[4], row("Answers, in %", "recent")[4] !== "-"], ["-", true]);
  assert.match(report, /Left out.*:\n {2}s01 pi-tuck-1, from stretch 2 on: no compaction: .*the writer is gone/);
  assert.match(report, /Errors of extensions.*:\n {2}s01 pi-tuck-1, answers after 1, none: .*before_agent_start: .*no memory here/);
});

test("an answer child must not grade the last assistant message of the replay", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  const stale = JSON.stringify({ answers: [{ id: "q1", answer: "v0" }] });
  write(join(dir, "sessions"), "long.jsonl", Array.from({ length: 41 }, (_, i) => [
    says(user(`${i === 0 ? "FACT decision f0 is v0.\n" : ""}${"words of the user ".repeat(150)}`)),
    says(assistant("I look.", [`c${i}`])), says(result(`row of output ${i}\n`.repeat(150), `c${i}`)), says(assistant(stale)),
  ]).flat());
  const mute = join(dir, "mute.mjs");
  writeFileSync(mute, `export default (pi) => {
  pi.on("input", () => ({ action: "handled" }));
  pi.on("session_before_compact", ({ preparation }) => ({ compaction: { summary: "TUCKED", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } }));
};`);
  const ran = run(["--arms", "pi-tuck", "--pi-tuck", mute, "--out", join(dir, "out"), "--compactions", "1", "--ask-after", "1", "--window", "60000", "--keep-recent", "1000"], dir);
  assert.equal(ran.status, 2, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /pi-tuck-1, answers after 1, none is left out: .*no answer/);
  assert.ok(!readdirSync(join(dir, "out")).includes("report.txt"));
});

test("a refused answer does not prompt for JSON again", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 40);
  const requests = join(dir, "requests.jsonl");
  const ran = run(["--arms", "full", "--compactions", "1", "--ask-after", "1", "--out", join(dir, "out"), "--window", "60000", "--keep-recent", "1000"], dir, "400000", { SCRIPTED_REFUSAL: "answer each question", SCRIPTED_LOG: requests });
  assert.equal(ran.status, 2, ran.stdout + ran.stderr);
  assert.equal(readFileSync(requests, "utf8").split("\n").filter((line) => line.includes("Reply with the JSON only.")).length, 0);
  assert.match(ran.stdout, /full-1, answers after 1, none is left out: .*provider refused/);
});

test("a refusal of the model that writes the questions is not asked for again", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 40);
  const requests = join(dir, "requests.jsonl");
  const ran = run(["--arms", "full", "--compactions", "1", "--ask-after", "1", "--out", join(dir, "out"), "--window", "60000", "--keep-recent", "1000"], dir, "400000", { SCRIPTED_REFUSAL: "===== CUTOFF =====", SCRIPTED_LOG: requests });
  assert.equal(ran.status, 2, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /s01 is left out: the provider refused the request/);
  assert.equal(readFileSync(requests, "utf8").trim().split("\n").length, 1);
});

test("a turn of the agent that fails ends the replay there, and an eval with no answer at all ends with an error", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 80);
  const fail = { SCRIPTED_FAIL: "Reply with the word OK", SCRIPTED_ERROR: "the agent is gone" };
  const { status, stdout, stderr } = run(["--arms", "recent,now", "--out", join(dir, "out"), ...SHORT], dir, "400000", fail);
  assert.equal(status, 0, stdout + stderr);
  assert.match(stdout, /s01 now-1, from stretch 1 on is left out: turn 1 of \d+ failed: the agent is gone/);
  assert.match(readFileSync(join(dir, "out/report.txt"), "utf8"), /Left out.*:\n {2}s01 now-1, from stretch 1 on: turn 1 of/);
  // A turn that brings no answer at all is no turn either, whatever the one before it said.
  writeFileSync(join(dir, "mute.mjs"), 'let count = 0;\nexport default (pi) => pi.on("input", () => (++count > 1 ? { action: "handled" } : undefined));');
  const mute = run(["--arms", "recent,eidnara", "--eidnara", join(dir, "mute.mjs"), "--out", join(dir, "mute"), ...SHORT], dir);
  assert.match(mute.stdout, /s01 eidnara-1, from stretch 1 on is left out: turn 2 of \d+ failed: no answer/);
  const none = run(["--arms", "now", "--out", join(dir, "none"), ...SHORT], dir, "400000", fail);
  assert.equal(none.status, 2, none.stdout);
  assert.match(none.stderr, /no session came through/);
  assert.ok(!readdirSync(join(dir, "none")).includes("report.txt"));
});

test("the eval plays a session through ten compactions in each arm and prints answers, waiting, tokens and dollars", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 80);
  const arms = "full,recent,pi,v0.3,waiting,now,pi-tuck";
  // A stand-in for another writer that uses no model.
  // Like pi-tuck it steps aside where the settings turn compaction off.
  writeFileSync(join(dir, "tuck.mjs"), 'export default (pi) => pi.on("session_before_compact", ({ preparation }) => preparation.settings.enabled && ({ compaction: { summary: "TUCKED FACT decision f0 is v0.", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: 1 } }));');
  const args = ["--arms", arms, "--pi-tuck", join(dir, "tuck.mjs"), "--out", join(dir, "out"), "--window", "60000", "--keep-recent", "1000", "--pace", "0.2", "--jobs", "6"];
  const plan = run([...args, "--plan"], dir);
  assert.equal(plan.status, 0, plan.stderr);
  assert.match(plan.stdout, /1 sessions, 10 compactions each, questions after 1, 3, 10/);
  assert.match(plan.stdout, /Roughly \$0 in all/);
  assert.ok(!readdirSync(dir).includes("out"));

  const { status, stdout, stderr } = run(args, dir);
  assert.equal(status, 0, stdout + stderr);
  assert.doesNotMatch(stdout, /left out|error of an extension/);
  const replay = (arm) => JSON.parse(readFileSync(join(dir, "out/s01", `${arm}-1`, "replay.json"), "utf8")).steps;
  for (const arm of ["recent", "pi", "v0.3", "waiting", "pi-tuck"]) assert.deepEqual(replay(arm).map(({ by, count, failure }) => [by, count, failure]), Array(10).fill(["command", 1, undefined]), arm);
  assert.ok(replay("full").every(({ count }) => count === 0));
  // Beside the agent the summary is there at the end of a turn, and nobody waits.
  assert.ok(replay("now").filter(({ by, wait }) => by === "end of a turn" && wait === 0).length >= 8, JSON.stringify(replay("now").map(({ by, wait }) => [by, wait])));
  const row = (title, arm) => { const lines = stdout.slice(stdout.indexOf(title)).split("\n"); return lines.find((line) => line.startsWith(`${arm} `)).trim().split(/\s{2,}/).slice(1); };
  const answers = (arm) => row("Answers, in %", arm);
  assert.equal(answers("full")[0], "100");
  assert.ok(Number(answers("recent")[0]) < 30 && Number(answers("waiting")[0]) > Number(answers("recent")[0]));
  assert.ok(Number(answers("pi-tuck")[0]) < 50);
  assert.match(stdout, /5 and more/);
  assert.ok(Number(row("What one compaction costs", "waiting")[1]) > 0 && Number(row("What one compaction costs", "pi-tuck")[5]) === 0);
  assert.ok(Number(row("What the agent reads", "full")[3]) > Number(row("What the agent reads", "waiting")[3]));
  assert.match(stdout, /now against waiting: seconds of waiting -/);
  assert.match(readFileSync(join(dir, "out/report.txt"), "utf8"), /1 sessions, \d+ questions/);
  // An arm whose extension leaves the summary to pi is left out, since its numbers would be pi's.
  writeFileSync(join(dir, "silent.mjs"), "export default () => {};");
  const silent = run(["--arms", "pi,pi-tuck", "--pi-tuck", join(dir, "silent.mjs"), "--out", join(dir, "silent"), "--window", "60000", "--keep-recent", "1000"], dir);
  assert.match(silent.stdout, /pi-tuck-1 is left out: pi wrote a summary of its own/);
  // A second run takes everything from the disk.
  const again = run(args, dir);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /For questions and grades in this run: \$0\.00/);
});

test("behind a refused request the watch lets no other one out, and pi sees an error that it does not repeat", async () => {
  const model = { api: "x", provider: "p", id: "m" }, good = assistant("fine");
  /** A runtime that plays ANSWERS in turn, and what it was asked. */
  const play = (...answers) => {
    const asked = [];
    const runtime = { streamSimple(_, __, options) {
      asked.push(options);
      const answer = answers[asked.length - 1];
      if (answer instanceof Error) throw answer;
      return { async *[Symbol.asyncIterator]() { if (answer.event) await options.onProviderStreamEvent(answer.event, model); yield { type: "start", partial: answer }; yield { type: "done" }; }, result: async () => answer };
    } };
    return { runtime, asked, watch: watchRequests(runtime), send: (options = {}) => runtime.streamSimple(model, { messages: [] }, options).result() };
  };
  const seen = [];
  const refusal = { type: "response.refusal.delta", delta: "no" };
  const a = play(good, { ...assistant("I cannot."), event: refusal }, good);
  assert.equal(await a.send({ maxRetries: 6, onProviderStreamEvent: (event) => { seen.push(event); } }), good);
  assert.equal(a.watch.reason(), undefined);
  const refused = await a.send({ onProviderStreamEvent: (event) => { seen.push(event); } });
  assert.deepEqual([refused.stopReason, refused.errorMessage, refused.content, refused.usage], ["error", "the provider refused a request", [], assistant("").usage]);
  assert.equal((await a.send()).errorMessage, "the provider refused a request");
  assert.deepEqual([a.asked.length, a.asked[0].maxRetries, seen, a.watch.refused()], [2, 0, [refusal], true]);
  // A stop in the error alone counts too. A fault and an abort are handed on, and the next request goes out.
  const b = play({ ...assistant(""), stopReason: "error", errorMessage: "Provider stopped with: content_filtered" }, good);
  assert.equal((await b.send()).errorMessage, "the provider refused a request");
  assert.equal((await b.send()).stopReason, "error");
  assert.equal(b.asked.length, 1);
  const c = play({ ...assistant(""), stopReason: "error", errorMessage: "503 busy" }, { ...assistant(""), stopReason: "aborted" }, new Error("no route"), good);
  assert.deepEqual([(await c.send()).errorMessage, (await c.send()).stopReason, (await c.send()).errorMessage, (await c.send()).stopReason], ["503 busy", "aborted", "Error: no route", "stop"]);
  assert.equal(c.watch.refused(), false);
});

test("a refusal that an extension hides behind its own summary ends the replay", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 40);
  writeFileSync(join(dir, "hides.mjs"), `export default (pi) => pi.on("session_before_compact", async ({ preparation }, ctx) => {
  await ctx.modelRegistry.streamSimple(ctx.model, { messages: [{ role: "user", content: "MADE REFUSAL", timestamp: 1 }] }, {}).result();
  return { compaction: { summary: "TUCKED", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } };
});`);
  const ran = run(["--arms", "pi-tuck", "--pi-tuck", join(dir, "hides.mjs"), "--compactions", "1", "--ask-after", "1", "--out", join(dir, "out"), "--window", "60000", "--keep-recent", "1000"], dir, "400000", { SCRIPTED_REFUSAL: "MADE REFUSAL" });
  assert.equal(ran.status, 2, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /pi-tuck-1, from stretch 1 on is left out: compaction failed: the provider refused a request/);
});

test("a refusal is not a native pi summary", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 40);
  const out = join(dir, "out");
  const ran = run(["--arms", "recent,pi", "--compactions", "1", "--ask-after", "1", "--out", out, "--window", "60000", "--keep-recent", "1000"], dir, "400000", { SCRIPTED_REFUSAL: "<conversation>" });
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  const files = readdirSync(join(out, "s01/pi-1"));
  const replay = JSON.parse(readFileSync(join(out, "s01/pi-1/replay.json"), "utf8"));
  assert.ok(!files.some((name) => /^answers-\d-.*(?<!\.job)\.json$/.test(name)), JSON.stringify({ files, replay }));
  assert.match(readFileSync(join(out, "report.txt"), "utf8"), /pi-1, from stretch 1 on: .*refus/);
});

/**
 * A failure only when this arm answers at its first checkpoint, with a separate extension error. The points are named out of order, and
 * the failing answer comes late, so that a later point would be through first if it could begin.
 */
function missedAnswer(dir, place = "ask-1-") {
  longSession(join(dir, "sessions"), 80);
  const ext = join(dir, "first.mjs"), out = join(dir, "out");
  writeFileSync(ext, `export default (pi) => {
  pi.on("session_before_compact", ({ preparation }) => ({ compaction: { summary: "TUCKED", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } }));
  pi.on("input", async ({ text }, ctx) => {
    if (!ctx.cwd.includes("${place}")) return;
    await new Promise((done) => setTimeout(done, 2_500));
    return { action: "transform", text: text + "\\nMADE_FAILURE" };
  });
  pi.on("before_agent_start", (_, ctx) => { if (ctx.cwd.includes("${place}")) throw new Error("made hook error"); });
};`);
  const ran = run(["--arms", "recent,pi-tuck", "--pi-tuck", ext, "--out", out, ...SHORT, "--ask-after", "2,1"], dir, "400000", { SCRIPTED_FAIL: "MADE_FAILURE", SCRIPTED_ERROR: "made terminal failure" });
  assert.equal(ran.status, 0, ran.stdout + ran.stderr);
  return readFileSync(join(out, "report.txt"), "utf8");
}

test("a failed answer disqualifies later checkpoints of that repeat", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  const report = missedAnswer(dir);
  assert.match(report, /pi-tuck-1, answers after 1, none: .*made terminal failure/);
  const row = report.split("\n").find((line) => line.startsWith("pi-tuck "))?.trim().split(/\s{2,}/);
  assert.ok(!row || row[5] === "-", report);
});

test("a point where only the answers with tools fail does not count without them either", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  const report = missedAnswer(dir, "ask-1-tools");
  assert.match(report, /pi-tuck-1, answers after 1, tools: .*made terminal failure/);
  const [answers] = report.split("Correct by kind");
  assert.ok(!answers.split("\n").some((line) => line.startsWith("pi-tuck ")), report);
});

test("a refusal behind the last answer of a point disqualifies it", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  // Five facts, so the questions fit one prompt, which comes second behind the one on the rules.
  longSession(join(dir, "sessions"), 5, 20);
  writeFileSync(join(dir, "asks.mjs"), `export default (pi) => {
  pi.on("session_before_compact", ({ preparation }) => ({ compaction: { summary: "TUCKED", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore } }));
  pi.on("agent_end", async (_, ctx) => {
    if (ctx.cwd.endsWith("ask-1-none-2")) await ctx.modelRegistry.streamSimple(ctx.model, { messages: [{ role: "user", content: "MADE REFUSAL", timestamp: 1 }] }, {}).result();
  });
};`);
  const ran = run(["--arms", "pi-tuck", "--pi-tuck", join(dir, "asks.mjs"), "--compactions", "1", "--ask-after", "1", "--out", join(dir, "out"), "--window", "60000", "--keep-recent", "1000"], dir, "400000", { SCRIPTED_REFUSAL: "MADE REFUSAL" });
  assert.match(ran.stdout, /pi-tuck-1, answers after 1, none is left out: the provider refused a request/);
  assert.equal(ran.status, 2, ran.stdout + ran.stderr);
});

test("an answer that failed on a fault is asked for again by the next run, and a refused one is not", () => {
  for (const [refusal, again] of [[{}, true], [{ SCRIPTED_REFUSAL: "write down what governs it" }, false]]) {
    const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-")), requests = join(dir, "requests.jsonl");
    longSession(join(dir, "sessions"), 40);
    const args = ["--arms", "recent", "--compactions", "1", "--ask-after", "1", "--out", join(dir, "out"), "--window", "60000", "--keep-recent", "1000"];
    const fault = { SCRIPTED_FAIL: "write down what governs it", SCRIPTED_ERROR: "made terminal failure" };
    assert.equal(run(args, dir, "400000", again ? fault : refusal).status, 2);
    const second = run(args, dir, "400000", { SCRIPTED_LOG: requests });
    assert.equal(second.status, again ? 0 : 2, second.stdout + second.stderr);
    if (!again) assert.ok(!readdirSync(dir).includes("requests.jsonl"));
  }
});

test("extension errors survive a failed answer", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  const report = missedAnswer(dir);
  assert.match(report, /pi-tuck-1, answers after 1, none: .*made hook error/);
});

test("a failed automatic compaction during answering disqualifies the point", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 40);
  const ext = join(dir, "during.mjs"), out = join(dir, "out");
  writeFileSync(ext, `export default (pi) => {
  pi.on("input", ({ text }) => ({ action: "transform", text: text + "\\n" + "padding ".repeat(40000) }));
  pi.on("session_before_compact", ({ reason, preparation }) => ({ compaction: {
    get summary() { if (reason !== "manual") throw new Error("made overflow writer failure"); return "TUCKED"; },
    firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore,
  } }));
};`);
  const ran = run(["--arms", "pi-tuck", "--pi-tuck", ext, "--out", out, "--compactions", "1", "--ask-after", "1", "--window", "60000", "--keep-recent", "1000"], dir);
  assert.equal(ran.status, 2, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /pi-tuck-1, answers after 1, none .*made overflow writer failure/);
});

test("a replay sends no more turns in a stretch after a compaction fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 80);
  const ext = join(dir, "early.mjs"), out = join(dir, "out"), requests = join(dir, "requests.jsonl");
  writeFileSync(ext, `export default (pi) => pi.on("session_before_compact", ({ preparation }) => ({ compaction: {
    get summary() { throw new Error("made early writer failure"); },
    firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: preparation.tokensBefore,
  } }));`);
  const ran = run(["--arms", "eidnara", "--eidnara", ext, "--out", out, "--compactions", "1", "--ask-after", "1", "--window", "18000", "--keep-recent", "1000", "--pace", "0"], dir, "400000", { SCRIPTED_LOG: requests });
  assert.equal(ran.status, 2, ran.stdout + ran.stderr);
  assert.match(ran.stdout, /eidnara-1, from stretch 1 on is left out: no compaction: .*made early writer failure/);
  const turns = readFileSync(requests, "utf8").split("\n").filter((line) => line.includes("Reply with the word OK"));
  assert.equal(turns.length, 1, JSON.stringify(turns.map((line) => JSON.parse(line).size)));
});

test("pi does not retry an agent refusal ending with a transport error", () => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  longSession(join(dir, "sessions"), 40);
  const requests = join(dir, "requests.jsonl"), fail = "write down what governs it";
  const ran = run(["--arms", "full", "--compactions", "1", "--ask-after", "1", "--out", join(dir, "out"), "--window", "60000", "--keep-recent", "1000"], dir, "400000", { SCRIPTED_REFUSAL: fail, SCRIPTED_FAIL: fail, SCRIPTED_ERROR: "503 made stream interruption", SCRIPTED_WRITER: "", SCRIPTED_LOG: requests });
  assert.equal(ran.status, 2, ran.stdout + ran.stderr);
  const refused = readFileSync(requests, "utf8").split("\n").filter((line) => line.includes(fail));
  assert.equal(refused.length, 1, "no retry or remaining tool mode after the refusal");
});
