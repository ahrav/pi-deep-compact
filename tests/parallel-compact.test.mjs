// Two `compact` commands in one instant, in a real pi process. pi starts both, since each of them first waits for the end of other work.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const PI = join(ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const lines = (path) => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line));

/** Three turns of the agent, and then two compactions at once. */
async function twice(t, env) {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-twice-")), agent = join(dir, "agent"), log = join(dir, "requests.jsonl"), sessions = join(dir, "sessions");
  mkdirSync(agent);
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ cacheWarming: "off", compaction: { enabled: false, keepRecentTokens: 1 } }));
  const child = spawn(process.execPath, [PI, "--mode", "rpc", "--session-dir", sessions, "--no-extensions", "-e", join(ROOT, "tests/scripted-provider.mjs"), "-e", ROOT, "--model", "scripted/m"], {
    cwd: dir, env: { ...process.env, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", PI_STOPS_STAY: "", FILTER_RECOVERY_ORDER: "", SCRIPTED_LOG: log, ...env }, stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const ended = new Promise((resolve) => child.once("exit", resolve));
  const send = (...commands) => child.stdin.write(commands.map((command) => `${JSON.stringify(command)}\n`).join(""));
  const responses = {};
  let turns = 0;
  const prompt = () => send({ type: "prompt", message: `Round ${++turns}. ${"synthetic words ".repeat(3_000)}` });
  prompt();
  for await (const line of createInterface({ input: child.stdout })) {
    const event = JSON.parse(line);
    if (event.type === "agent_settled" && turns < 3) prompt();
    else if (event.type === "agent_settled") send({ id: "first", type: "compact" }, { id: "second", type: "compact" });
    if (event.type === "response" && event.command === "compact") responses[event.id] = event;
    if (Object.keys(responses).length === 2) break;
  }
  child.kill();
  await ended;
  const [file] = readdirSync(sessions, { recursive: true }).filter((name) => name.endsWith(".jsonl"));
  return { ...responses, notes: lines(log).filter(({ kind }) => kind === "notes"), compactions: lines(join(sessions, file)).filter(({ type }) => type === "compaction") };
}

test("of two compactions at once one sends a note that the provider stops, and the first command says so", { timeout: 20_000 }, async (t) => {
  const { first, second, notes, compactions } = await twice(t, { SCRIPTED_FAIL: "Keep the rules of the work complete.", SCRIPTED_ERROR: "Provider stopped with: content_filtered" });
  assert.equal(notes.length, 1);
  assert.match(first.error, /provider stopped the summary/);
  assert.equal(second.success, false);
  assert.equal(compactions.length, 0);
});

test("of two compactions at once one writes a summary, and it stands in the session", { timeout: 20_000 }, async (t) => {
  const { first, second, notes, compactions } = await twice(t, {});
  assert.deepEqual([first.success, second.success], [true, false]);
  assert.equal(new Set(notes.map(({ prompt }) => prompt)).size, notes.length);
  assert.deepEqual(compactions.map(({ summary }) => summary), [first.data.summary]);
});
