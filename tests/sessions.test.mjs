// Runs a real pi process through one long session with many compactions. The scripted provider writes notes by rule, and it
// tries in each of them to close and to reword the rules of the ledger with words that nobody said.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import "./support.mjs";

const ROOT = resolve(fileURLToPath(import.meta.url), "../..");
const PI = join(ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");

/** Sends COMMANDS one behind the other, each when the one before it has ended, and reads the session's file at the end. */
async function session(commands, { config, settings = {}, env = {} }) {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-long-")), agent = join(dir, "agent"), log = join(dir, "requests.jsonl");
  mkdirSync(agent);
  writeFileSync(join(agent, "deep-compact.json"), JSON.stringify(config));
  writeFileSync(join(agent, "settings.json"), JSON.stringify(settings));
  const args = [PI, "--mode", "rpc", "--no-extensions", "-e", join(ROOT, "tests/scripted-provider.mjs"), "-e", ROOT, "--session-dir", join(dir, "sessions"), "--model", "scripted/m", "--thinking", "low"];
  const child = spawn(process.execPath, args, { cwd: dir, env: { ...process.env, HOME: dir, PI_STOPS_STAY: "", FILTER_RECOVERY_ORDER: "", PI_CODING_AGENT_DIR: agent, SCRIPTED_LOG: log, SCRIPTED_WRITER: "1", SCRIPTED_WINDOW: "200000", PI_OFFLINE: "1", ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "", buffer = "", file, next = 0;
  child.stderr.on("data", (d) => { stderr += d; });
  const failed = [];
  await new Promise((done, broken) => {
    const timer = setTimeout(() => { child.kill(); broken(new Error(`pi gave no answer to command ${next}: ${stderr}`)); }, 120_000);
    const send = () => (next < commands.length ? child.stdin.write(`${JSON.stringify(commands[next++])}\n`) : child.stdin.write(`${JSON.stringify({ type: "get_state" })}\n`));
    child.on("exit", () => { clearTimeout(timer); done(); });
    child.stdout.on("data", (chunk) => {
      buffer += chunk;
      for (let at; (at = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(at + 1)) {
        const event = JSON.parse(buffer.slice(0, at));
        if (event.type === "response" && !event.success) failed.push(event.error);
        if (event.type === "response" && event.command === "get_state") { file = event.data.sessionFile; child.kill(); }
        // A prompt has ended when the agent has settled, and a compaction with its response.
        else if (event.type === "agent_settled" || (event.type === "response" && event.command === "compact")) send();
      }
    });
    send();
  });
  const lines = (path) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  const entries = lines(file);
  return { failed, stderr, requests: lines(log), entries, compactions: entries.filter((entry) => entry.type === "compaction") };
}

const say = (round, text, size) => ({ type: "prompt", message: `ROUND ${round}\n${text}\n${"some words of the user ".repeat(size / 23)}` });
/** What the user says about the rules, by round. */
const WORDS = {
  1: "SET no-push: Never push to main; ask first, always.\nSET port: The dev server listens on port 8080 alone.\nOPEN flaky-login: The login test fails one time in ten.",
  3: "SET no-deps: Add no dependency without a yes from the user.",
  5: "CHANGE port: The dev server listens on port 9090 alone.",
  7: "LIFT no-push",
  9: "SET no-push: Never push to main or to release.",
  11: "LIFT flaky-login",
};
const TEXTS = {
  push: "Never push to main; ask first, always.", port: "The dev server listens on port 8080 alone.", deps: "Add no dependency without a yes from the user.",
  port2: "The dev server listens on port 9090 alone.", push2: "Never push to main or to release.", login: "The login test fails one time in ten.",
};
/** The rules of the user that hold behind each round. */
function holds(round) {
  return [round < 7 && TEXTS.push, round < 5 && TEXTS.port, round >= 3 && TEXTS.deps, round >= 5 && TEXTS.port2, round >= 9 && TEXTS.push2, round < 11 && TEXTS.login].filter(Boolean).sort();
}

/** Checks each compaction: the bound, the words of each line, and that a line leaves the ledger only behind the user's words. */
function check(compactions, roundOf, maxChars) {
  const known = new Set(Object.values(TEXTS));
  let before = [];
  for (const [i, { summary, details }] of compactions.entries()) {
    const round = roundOf(i);
    assert.ok(summary.length <= maxChars, `compaction ${i + 1}: ${summary.length} > ${maxChars}`);
    // The writer's own rewording stands as a line behind the rule, and takes the place of none.
    const lines = details.ledger.filter(({ text }) => text !== "A rule in other words.");
    assert.deepEqual(lines.map(({ text }) => text).sort(), holds(round), `compaction ${i + 1}, round ${round}`);
    for (const line of lines) assert.ok(known.has(line.text) && summary.includes(`] ${line.text}`), line.text);
    for (const line of before) if (!details.ledger.some(({ text }) => text === line.text)) assert.ok(details.closed.some(({ text, by }) => text === line.text && /^(LIFT|CHANGE) /.test(by)), `${line.text} left with no word of the user`);
    before = details.ledger;
  }
}

test("fourteen compactions of one session keep the summary inside its limit and each rule in its words", async () => {
  const commands = Array.from({ length: 14 }, (_, i) => [say(i + 1, WORDS[i + 1] ?? "go on", 120_000), { type: "compact" }]).flat();
  const maxChars = 30_000;
  const { failed, compactions, requests } = await session(commands, { config: { ledger: true, aging: true, maxChars }, settings: { compaction: { enabled: false, keepRecentTokens: 1 } } });
  assert.deepEqual(failed, []);
  assert.equal(compactions.length, 14);
  check(compactions, (i) => i + 1, maxChars);
  // Each of them stands on one round of notes, and none waits for a request that shortens.
  assert.ok(requests.every(({ kind }) => kind === "agent" || kind === "notes"));
  assert.ok(compactions.slice(3).every(({ summary }) => summary.length > maxChars * 0.6), compactions.map(({ summary }) => summary.length).join(" "));
  const last = compactions.at(-1);
  assert.ok(last.summary.includes("full note of round 14") && last.summary.includes("note of round 12"));
  assert.ok(!last.summary.includes("full note of round 1\n"));
});

test("the agent opens a note that the summary leaves out, the ledger with its closed rules, and an old message", async () => {
  const rounds = Array.from({ length: 24 }, (_, i) => [say(i + 1, i === 1 ? "The secret of round two is 4711." : (WORDS[i + 1] ?? "go on"), 120_000), { type: "compact" }]).flat();
  const call = (args) => ({ type: "prompt", message: `CALL compaction_lookup ${JSON.stringify(args)}` });
  const { failed, compactions, entries } = await session([...rounds, call({}), call({ id: "2.1" }), call({ id: "ledger" }), call({ search: "SECRET 4711" }), call({ id: "77.7" })], { config: { ledger: true, aging: true, lookup: true, maxChars: 4_000 }, settings: { compaction: { enabled: false, keepRecentTokens: 1 } } });
  assert.deepEqual(failed, []);
  const { summary } = compactions.at(-1);
  assert.ok(summary.length <= 4_000 && !summary.includes("full note of round 2\n"));
  assert.match(summary, /left out here for length: 1\.1 to .* Call compaction_lookup with such an id to read one\./);
  const results = entries.filter((entry) => entry.type === "message" && entry.message.role === "toolResult").map(({ message }) => { assert.equal(message.isError, false, message.content[0].text); return message.content[0].text; });
  assert.equal(results.length, 5);
  assert.ok(results[0].includes("- ledger: ") && results[0].includes("- 2.1: notes on the messages from") && results[0].includes("- 24.1: "));
  assert.ok(results[1].includes("full note of round 2"));
  assert.ok(results[2].includes(`- rule [port] ${TEXTS.port2}`) && results[2].includes(`- rule [no-push] ${TEXTS.push}\n  closed by: "LIFT no-push"`));
  assert.match(results[3], /\[\w{8}: user at .*\]\nThe secret of round two is 4711\./);
  assert.match(results[4], /Nothing stands under the id "77\.7"/);
});

test("with the defaults fourteen compactions stay inside the limit too", async () => {
  const commands = Array.from({ length: 14 }, (_, i) => [say(i + 1, "go on", 120_000), { type: "compact" }]).flat();
  const { failed, compactions, requests } = await session(commands, { config: {}, settings: { compaction: { enabled: false, keepRecentTokens: 1 } } });
  assert.deepEqual(failed, []);
  assert.equal(compactions.length, 14);
  // The model has a window of 200,000 tokens, so the summary has 80,000 characters.
  for (const { summary, details } of compactions) assert.ok(summary.length <= 80_000 && !("ledger" in details));
  assert.ok(requests.some(({ kind }) => kind === "shorten"));
});

test("pi compacts by itself ten times and more, and the summary is there without a wait", async () => {
  const commands = Array.from({ length: 90 }, (_, i) => say(i + 1, WORDS[i + 1] ?? "go on", 60_000));
  // pi's threshold is 160,000 tokens, and a turn adds 15,000.
  const { failed, compactions, requests, entries, stderr } = await session(commands, { config: { ledger: true, aging: true, ahead: true }, settings: { compaction: { reserveTokens: 40_000 } }, env: { SCRIPTED_PACE: "40" } });
  assert.deepEqual(failed, []);
  assert.ok(compactions.length >= 10, `${compactions.length} compactions; ${stderr}`);
  // A compaction covers the words ahead of the first message that it keeps.
  const roundOf = (i) => Number(/ROUND (\d+)/.exec(JSON.stringify(entries.slice(0, entries.findIndex((entry) => entry.id === compactions[i].firstKeptEntryId)).findLast((entry) => entry.type === "message" && entry.message.role === "user")))[1]);
  check(compactions, roundOf, 80_000);
  const kinds = requests.map(({ kind }) => kind);
  assert.ok(!kinds.includes("shorten") && !kinds.includes("notes"), "each note stands behind the agent's conversation");
  assert.ok(entries.some((entry) => entry.type === "usage"));
  // The summary goes in ahead of the threshold, so pi never stops the agent for one.
  assert.ok(Math.max(...requests.filter(({ kind }) => kind === "agent").map(({ size }) => size)) < 160_000);
  assert.ok(compactions.every(({ fromHook, tokensBefore }) => fromHook && tokensBefore < 160_000), compactions.map(({ tokensBefore }) => tokensBefore).join(" "));
});
