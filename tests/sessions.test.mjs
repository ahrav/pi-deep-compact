// Runs a real pi process through one long session with many compactions. The scripted provider writes notes by rule.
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
test("a small window leaves room for work between two compactions", async () => {
  // Version 0.3 let the summary fill the window, and pi compacted behind nearly every prompt.
  const { failed, compactions } = await session(Array.from({ length: 60 }, (_, i) => say(i + 1, "go on", 12_000)), { config: {}, env: { SCRIPTED_WINDOW: "64000" } });
  assert.deepEqual(failed, []);
  assert.ok(compactions.length >= 3 && compactions.length <= 10, `${compactions.length} compactions`);
});

test("with the defaults fourteen compactions stay inside the limit too", async () => {
  const commands = Array.from({ length: 14 }, (_, i) => [say(i + 1, "go on", 120_000), { type: "compact" }]).flat();
  const { failed, compactions, requests } = await session(commands, { config: {}, settings: { compaction: { enabled: false, keepRecentTokens: 1 } } });
  assert.deepEqual(failed, []);
  assert.equal(compactions.length, 14);
  for (const { summary } of compactions) assert.ok(summary.length <= 150_000);
  assert.ok(requests.some(({ kind }) => kind === "shorten"));
});

test("pi compacts by itself ten times and more, and the summary is there without a wait", async () => {
  const commands = Array.from({ length: 90 }, (_, i) => say(i + 1, "go on", 60_000));
  // pi's threshold is 160,000 tokens, and a turn adds 15,000.
  const { failed, compactions, requests, entries, stderr } = await session(commands, { config: { ahead: true, maxChars: 60_000 }, settings: { compaction: { reserveTokens: 40_000 } }, env: { SCRIPTED_PACE: "40" } });
  assert.deepEqual(failed, []);
  assert.ok(compactions.length >= 10, `${compactions.length} compactions; ${stderr}`);
  // Each compaction keeps the messages from where it was written on, and the next one takes them.
  const rounds = compactions.map(({ firstKeptEntryId }) => Number(/ROUND (\d+)/.exec(JSON.stringify(entries.slice(entries.findIndex(({ id }) => id === firstKeptEntryId)).find((entry) => entry.message?.role === "user")))[1]));
  for (const [i, { summary }] of compactions.entries()) assert.ok(summary.length <= 60_000 && summary.includes(`full note of round ${(rounds[i - 1] ?? 1)}`), `compaction ${i + 1}`);
  assert.ok(!requests.some(({ kind }) => kind === "notes"), "each note stands behind the agent's conversation");
  // The summary goes in ahead of the threshold, so pi never stops the agent for one.
  assert.ok(Math.max(...requests.filter(({ kind }) => kind === "agent").map(({ size }) => size)) < 160_000);
  assert.ok(compactions.every(({ fromHook, tokensBefore }) => fromHook && tokensBefore < 160_000), compactions.map(({ tokensBefore }) => tokensBefore).join(" "));
});

test("a refusal that pi keeps as a good answer lets no summary out, and a later answer does", async () => {
  const ask = (rounds) => session([...Array.from({ length: 3 }, (_, i) => say(i + 1, "go on", 60_000)), say(4, "REFUSE HERE", 23), ...rounds, { type: "compact" }], { config: {}, settings: { compaction: { keepRecentTokens: 1 } }, env: { SCRIPTED_REFUSAL: "REFUSE HERE" } });
  const stopped = await ask([]);
  assert.match(stopped.failed.join(), /stopped a turn that no answer follows/);
  assert.deepEqual(stopped.requests.map(({ kind }) => kind), ["agent", "agent", "agent", "agent"]);
  assert.equal(stopped.compactions.length, 0);
  assert.equal(stopped.entries.filter(({ customType }) => customType === "deep-compact-refused").length, 1);
  const answered = await ask([say(5, "go on", 23)]);
  assert.deepEqual(answered.failed, []);
  assert.equal(answered.compactions.length, 1);
});

test("behind a turn that the provider stopped a real pi sends no note, and it puts no summary in place", async () => {
  // Past 120,000 tokens the notes begin. They are still out as the provider stops the turn behind that, and they end on a fault.
  const commands = [...Array.from({ length: 8 }, (_, i) => say(i + 1, "go on", 60_000)), ...[9, 10, 11].map((round) => say(round, "STOP HERE", 23)), { type: "compact" }];
  const { failed, compactions, requests } = await session(commands, { config: { ahead: true }, settings: { compaction: { reserveTokens: 40_000 } }, env: { SCRIPTED_PACE: "300", SCRIPTED_LATE: "450", SCRIPTED_STOP: "STOP HERE" } });
  const stopped = requests.findIndex(({ kind, prompt }) => kind === "agent" && prompt.includes("STOP HERE"));
  assert.ok(requests.slice(0, stopped).some(({ kind }) => kind === "live"), "the notes were out ahead of the stop");
  assert.deepEqual(requests.slice(stopped).map(({ kind }) => kind), ["agent", "agent", "agent"]);
  assert.match(failed.join(), /stopped a turn that no answer follows/);
  assert.equal(compactions.length, 0);
});

test("no note goes out after pi has reported a stop that it has not yet persisted", async () => {
  const commands = [...Array.from({ length: 8 }, (_, i) => say(i + 1, "go on", 60_000)), say(9, "STOP HERE", 23), { type: "compact" }];
  const { failed, compactions, requests } = await session(commands, { config: { ahead: true }, settings: { compaction: { reserveTokens: 40_000 } }, env: { SCRIPTED_PACE: "300", SCRIPTED_STOP_PAUSE: "500", SCRIPTED_STOP: "STOP HERE" } });
  const kinds = requests.map(({ kind }) => kind);
  const seen = kinds.indexOf("agent-stop-observed"), finished = kinds.indexOf("message-end-finished");
  assert.ok(seen >= 0 && finished > seen);
  assert.ok(kinds.slice(0, seen).includes("live"), "notes were out as the stop arrived");
  assert.deepEqual(kinds.slice(seen + 1), ["message-end-finished"]);
  assert.match(failed.join(), /stopped a turn that no answer follows/);
  assert.equal(compactions.length, 0);
});

test("a refusal in the agent's stream ends the notes beside it, and no summary goes in", async () => {
  const commands = [...Array.from({ length: 8 }, (_, i) => say(i + 1, "go on", 60_000)), say(9, "REFUSE HERE", 23), { type: "compact" }];
  const { failed, compactions, requests, entries } = await session(commands, { config: { ahead: true }, settings: { compaction: { reserveTokens: 40_000 } }, env: { SCRIPTED_PACE: "300", SCRIPTED_LATE: "450", SCRIPTED_REFUSAL: "REFUSE HERE" } });
  const refused = requests.findIndex(({ kind, prompt }) => kind === "agent" && prompt.includes("REFUSE HERE"));
  assert.ok(requests.slice(0, refused).some(({ kind }) => kind === "live"), "the notes were out ahead of the refusal");
  assert.deepEqual(requests.slice(refused).map(({ kind }) => kind), ["agent"]);
  assert.equal(entries.filter(({ customType }) => customType === "deep-compact-refused").length, 1);
  assert.match(failed.join(), /stopped a turn that no answer follows/);
  assert.equal(compactions.length, 0);
});
