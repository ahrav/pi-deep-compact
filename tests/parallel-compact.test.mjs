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

/** Three turns of the agent, and then two compactions at once. `before` and `after` are extensions that pi asks ahead of this one and behind it. */
async function twice(t, env, { before, after } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-twice-")), agent = join(dir, "agent"), log = join(dir, "requests.jsonl"), sessions = join(dir, "sessions");
  mkdirSync(agent);
  writeFileSync(join(agent, "settings.json"), JSON.stringify({ cacheWarming: "off", compaction: { enabled: false, keepRecentTokens: 1 } }));
  const early = join(dir, "early.mjs"), later = join(dir, "later.mjs");
  if (before) writeFileSync(early, before);
  if (after) writeFileSync(later, after);
  const extensions = [join(ROOT, "tests/scripted-provider.mjs"), ...(before ? [early] : []), ROOT, ...(after ? [later] : [])];
  const child = spawn(process.execPath, [PI, "--mode", "rpc", "--session-dir", sessions, "--no-extensions", ...extensions.flatMap((path) => ["-e", path]), "--model", "scripted/m"], {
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

const STOPPED = { SCRIPTED_FAIL: "Keep the rules of the work complete.", SCRIPTED_ERROR: "Provider stopped with: content_filtered" };

test("of two compactions at once one sends a note that the provider stops, and the first command says so", { timeout: 20_000 }, async (t) => {
  // The other extension takes a while for the first one alone, so pi has the answer to the second one early.
  const slow = `export default (pi) => {
    let asked = 0;
    pi.on("session_before_compact", () => (++asked === 1 ? new Promise((done) => setTimeout(done, 80)) : undefined));
  };`;
  for (const more of [{}, { after: slow }]) {
    const { first, second, notes, compactions } = await twice(t, STOPPED, more);
    assert.match(first.error, /provider stopped the summary/);
    assert.deepEqual([second.success, notes.length, compactions.length], [false, 1, 0]);
    const good = await twice(t, {}, more);
    assert.deepEqual([good.first.success, good.second.success, good.notes.length], [true, false, 1]);
    assert.deepEqual(good.compactions.map(({ summary }) => summary), [good.first.data.summary]);
  }
});

test("a second compaction that another extension held up until the first summary stood sends nothing", { timeout: 20_000 }, async (t) => {
  const { first, second, notes, compactions } = await twice(t, {}, { before: `export default (pi) => {
    let asked = 0, go;
    const stood = new Promise((done) => { go = done; });
    pi.on("session_before_compact", () => (++asked === 2 ? stood : undefined));
    pi.on("session_compact", () => { go(); });
  };` });
  assert.deepEqual([first.success, second.success, notes.length, compactions.length], [true, false, 1, 1]);
});

test("a second compaction that comes behind the first answer, ahead of pi's taking it, sends nothing and leaves that answer", { timeout: 40_000 }, async (t) => {
  // The one ahead holds the second question until the first has passed this extension. The one behind holds the first for half a second.
  const gap = {
    before: `export default (pi) => {
      let asked = 0, go;
      const past = new Promise((done) => { go = done; });
      pi.events.on("test:first-is-past", () => { go(); });
      pi.on("session_before_compact", () => (++asked === 2 ? past : undefined));
    };`,
    after: `export default (pi) => {
      let asked = 0;
      pi.on("session_before_compact", () => {
        if (++asked !== 1) return;
        pi.events.emit("test:first-is-past", {});
        return new Promise((done) => setTimeout(done, 500));
      });
    };`,
  };
  const good = await twice(t, {}, gap);
  assert.deepEqual([good.first.success, good.second.success, good.notes.length], [true, false, 1]);
  assert.deepEqual(good.compactions.map(({ summary }) => summary), [good.first.data.summary]);
  const { first, second, notes, compactions } = await twice(t, STOPPED, gap);
  assert.match(first.error, /provider stopped the summary/);
  assert.deepEqual([second.success, notes.length, compactions.length], [false, 1, 0]);
});
