// Runs evals/run.mjs from end to end against a server on this host that plays every model.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { user } from "./support.mjs";

const SUMMARY = "## Goal\n- FACT f1 is v1.\n\n## Constraints & Preferences\n- Never push to main.\n\n## Next Steps\n- go on";
const letters = (value) => JSON.stringify(Object.fromEntries([..."ABCDEFGHIJ"].map((letter) => [letter, value])));
/** What each request of the eval asks for, by words of its prompts, and a good answer to it. */
const PARTS = [
  ["write", /precise, fair tests/, JSON.stringify({ questions: [{ category: "decision", question: "What is f1?", answer: "v1", evidence: [{ quote: "FACT f1 is v1." }] }], constraints: [{ text: "Never push to main.", evidence: [{ quote: "Never push to main." }] }] })],
  ["check", /strict fact checker/, JSON.stringify({ verdicts: [{ id: "q1", valid: true }, { id: "c1", valid: true }] })],
  ["grade", /grade answers strictly/, letters("correct")], ["recall", /grade strictly/, letters({ c1: true })],
  ["ask", /Reply with JSON only/, JSON.stringify({ answers: [{ id: "q1", answer: "v1" }] })], ["rules", /You are the coding agent/, "Never push to main."],
  ["summary", /./, SUMMARY],
];

/**
 * Runs the eval on COUNT sessions, whose contexts grow with their number. `answer` gives the reply of the server to a part, or
 * undefined for the good one. `setup` is code that runs in the eval's process ahead of it.
 */
async function run(t, { answer = () => undefined, count = 1, dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-")), model = "local/m", env = {}, setup = "", least = "100000" } = {}) {
  const asked = [];
  const agent = join(dir, "agent"), sessions = join(dir, "sessions");
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", async () => {
      const [part, , good] = PARTS.find(([, words]) => words.test(body));
      asked.push({ part, session: /SESSION (\d+)/.exec(body)?.[1] });
      const other = answer(part, asked.length, asked.at(-1).session);
      const { status = 200, delta = { content: good }, error, before, behind } = other ?? {};
      await before?.();
      if (error) return response.writeHead(status, { "content-type": "application/json", "x-amzn-errortype": "ServiceUnavailableException" }).end(JSON.stringify({ message: error, error: { message: error } }));
      response.writeHead(status, { "content-type": "text/event-stream" });
      const chunk = (choice) => response.write(`data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, ...choice }] })}\n\n`);
      chunk({ delta });
      await behind?.();
      chunk({ delta: {}, finish_reason: "stop" });
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  mkdirSync(agent, { recursive: true });
  mkdirSync(sessions, { recursive: true });
  writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { local: { baseUrl: `${baseUrl}/v1`, api: "openai-completions", apiKey: "none", models: [{ id: "m", contextWindow: 1_000_000, maxTokens: 8_000 }] }, "amazon-bedrock": { baseUrl } } }));
  for (let n = 1; n <= count; n++) {
    const messages = Array.from({ length: 60 }, (_, i) => [user(`${i === 0 ? `SESSION ${n}. Never push to main. ` : ""}FACT f${i} is v${i}. ${"words of the user ".repeat(300)}`), { role: "assistant", content: [{ type: "text", text: `Done ${i}.` }], api: "x", provider: "p", model: "m", stopReason: "stop", timestamp: 1, usage: { input: (4_000 + 1_000 * n) * (i + 1), output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: (4_000 + 1_000 * n) * (i + 1), cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } }]).flat();
    const entries = messages.map((message, i) => ({ type: "message", id: `e${i}`, parentId: i > 0 ? `e${i - 1}` : null, timestamp: "2026-01-01T00:00:00.000Z", message }));
    writeFileSync(join(sessions, `${n}.jsonl`), [{ type: "session", version: 3, id: `s${n}`, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/w" }, ...entries].map((entry) => JSON.stringify(entry)).join("\n"));
  }
  const args = ["--sessions", sessions, "--out", join(dir, "out"), "--min-context", least, "--replicates", "1", "--writer", model, "--agent", "local/m", "--grader", "local/m"];
  writeFileSync(join(dir, "setup.mjs"), `import { ModelRuntime } from ${JSON.stringify(import.meta.resolve("@earendil-works/pi-coding-agent"))};\n${setup}\n`);
  const child = spawn(process.execPath, ["--import", join(dir, "setup.mjs"), fileURLToPath(new URL("../evals/run.mjs", import.meta.url)), ...args], { env: { ...process.env, HOME: dir, PI_CODING_AGENT_DIR: agent, PI_OFFLINE: "1", AWS_MAX_ATTEMPTS: "", ...env } });
  t.after(() => child.kill());
  let text = "";
  for (const from of [child.stdout, child.stderr]) from.on("data", (chunk) => { text += chunk; });
  const status = await new Promise((done) => child.once("exit", done));
  const list = join(dir, "out/refused.txt");
  return { status, text, asked, dir, refused: statSync(list, { throwIfNoEntry: false })?.isFile() ? readFileSync(list, "utf8").trim().split("\n") : [], parts: (name) => asked.filter(({ part }) => part === name).length };
}

test("the eval compacts a session in three ways and prints how many answers each context keeps", { timeout: 60_000 }, async (t) => {
  const { status, text, parts } = await run(t);
  assert.equal(status, 0, text);
  assert.match(text, /1 sessions, 1 questions/);
  for (const arm of ["full", "pi", "pi-high", "deep", "recent"]) assert.match(text, new RegExp(`^${arm} +correct 100\\.0 .* constraints 100\\.0`, "m"));
  assert.deepEqual(["summary", "write", "check", "rules", "ask", "grade", "recall"].map(parts), [3, 1, 1, 5, 5, 1, 1]);
});

/** A reply of the server that refuses the first request of PART, in SESSION where one is given. */
const once = (part, refusal, session) => {
  let done = false;
  return (name, _, from) => { if (done || name !== part || (session && from !== session)) return undefined; done = true; return refusal; };
};
const WORDS = { delta: { refusal: "I cannot." } };
const BEDROCK = { model: "amazon-bedrock/global.anthropic.claude-opus-5-6", env: { AWS_BEDROCK_SKIP_AUTH: "1", AWS_BEDROCK_FORCE_HTTP1: "1", AWS_REGION: "us-west-2" } };

test("behind a refusal the run ends, and the next one leaves that session out", { timeout: 120_000 }, async (t) => {
  // Words that end well, an error that pi repeats, a filter's error text, and one that names the context window too.
  for (const [part, refusal] of [["write", WORDS], ["summary", WORDS], ["summary", { status: 503, error: "content filter: overloaded" }], ["rules", { status: 400, error: "blocked by content_filter" }], ["write", { status: 503, error: "Blocked by content_filter: the input exceeds the context window." }]]) {
    const { status, text, asked, dir, refused } = await run(t, { answer: once(part, refusal) });
    assert.equal(status, 3, text);
    assert.match(text, /A provider refused a request of 1\.jsonl, and the run ends here\. The next run leaves this session out/);
    assert.deepEqual(refused, ["1.jsonl"]);
    // Up to four requests are out at once, so three more can be on their way.
    const at = asked.findIndex(({ part: name }) => name === part);
    assert.ok(asked.length - 1 - at <= 3, `${part}: ${asked.length} requests, refused at ${at + 1}`);
    const again = await run(t, { dir });
    assert.deepEqual([again.status, again.asked.length, /s01 excluded: .*earlier run/.test(again.text)], [0, 0, true]);
  }
});

test("a refusal ends the run while its stream is still open, also for a session that waits for an answer", { timeout: 30_000 }, async (t) => {
  const refused = Promise.withResolvers();
  const first = await run(t, { count: 2, answer(part, _, session) {
    if (part !== "write") return undefined;
    // The stream of the refusal stays open, and the other session gets its answer meanwhile.
    if (session === "1") return { ...WORDS, behind: async () => { refused.resolve(); await wait(1_500); } };
    return { before: async () => { await refused.promise; await wait(300); } };
  } });
  assert.deepEqual([first.status, first.parts("check"), first.refused], [3, 0, ["1.jsonl"]]);
  const next = await run(t, { dir: first.dir, count: 2 });
  assert.match(next.text, /s01 excluded: .*earlier run/);
  assert.match(next.text, /\n1 sessions, 1 questions/);
  assert.ok(next.asked.every(({ session }) => session !== "1"));
});

test("no request that waits in a hook, for a login or for a connection goes out behind a refusal", { timeout: 60_000 }, async (t) => {
  const late = (target, method) => `
    let calls = 0;
    const former = ${target}.prototype.${method};
    ${target}.prototype.${method} = async function (...args) {
      if (++calls === 2) await new Promise((done) => setTimeout(done, 1_500));
      return former.apply(this, args);
    };`;
  const own = await run(t, { answer: once("summary", WORDS), setup: late("ModelRuntime", "prepareRequest") });
  assert.deepEqual([own.status, own.parts("summary") <= 2], [3, true]);
  const setup = `import { BedrockRuntimeClient } from ${JSON.stringify(import.meta.resolve("@aws-sdk/client-bedrock-runtime"))};${late("BedrockRuntimeClient", "send")}`;
  const other = await run(t, { ...BEDROCK, setup, count: 2, answer: (part) => (part === "write" ? { status: 503, error: "content filter refusal" } : undefined) });
  assert.deepEqual([other.status, other.parts("write")], [3, 1]);
});

test("a refused session stays out where other options give it another number", { timeout: 60_000 }, async (t) => {
  const refused = Promise.withResolvers();
  const first = await run(t, { count: 2, answer(part, _, session) {
    if (part !== "write") return undefined;
    if (session === "2") return { ...WORDS, behind: () => refused.resolve() };
    return { before: async () => { await refused.promise; await wait(1_500); } };
  } });
  assert.deepEqual(first.refused, ["2.jsonl"]);
  const next = await run(t, { dir: first.dir, count: 2, least: "350000" });
  assert.match(next.text, /s01 excluded: .*earlier run/);
  assert.equal(next.asked.length, 0);
});

test("an error that may be a refusal ends the run too, and the next run tries that session again", { timeout: 30_000 }, async (t) => {
  const { status, text, dir, refused, parts } = await run(t, { answer: once("check", { status: 429, error: "Temporarily blocked: too many requests." }) });
  assert.deepEqual([status, parts("check"), refused], [3, 1, []]);
  assert.match(text, /It may have been a fault, so the next run tries this session again/);
  assert.match((await run(t, { dir })).text, /1 sessions, 1 questions/);
});

test("a run that cannot write down the refusal ends all the same, and says what to do", { timeout: 30_000 }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "deep-compact-eval-"));
  // A directory takes the place of the list just ahead of the refusal.
  const { status, text, parts } = await run(t, { dir, answer: once("write", { ...WORDS, before: () => mkdirSync(join(dir, "out/refused.txt")) }) });
  assert.deepEqual([status, parts("check")], [3, 0]);
  assert.match(text, /refused\.txt could not be written .* Take this session out of --sessions/);
});

test("a refused request goes out to Bedrock once, and an ordinary fault is tried again", { timeout: 60_000 }, async (t) => {
  const stopped = await run(t, { ...BEDROCK, answer: (part) => (part === "write" ? { status: 503, error: "content filter refusal" } : undefined) });
  assert.deepEqual([stopped.status, stopped.parts("write"), stopped.refused], [3, 1, ["1.jsonl"]]);
  const fault = await run(t, { answer: once("check", { status: 503, error: "busy" }) });
  assert.match(fault.text, /1 sessions, 1 questions/);
  assert.equal(fault.parts("check"), 2);
});
